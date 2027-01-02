//! Monomorphized `PhysicsBackend` Trait, Unified `StaticScene` Integrator,
//! Pre-Allocated Dynamic Body Pool, Zero-Alloc Collision Event Queue,
//! and Tier-A `rapier3d 0.36.1` / `rapier2d 0.36.1` Solver Integration.
//!
//! Enforces the 2-Tier Simulation Budget:
//! - `10,000` registered Rapier dynamic rigid bodies (`64` pooled player projectiles +
//!   `1,936` active awake dynamic bodies + `8,000` island-sleeping destructible stack bodies).
//! - O(N_awake) synchronization via `IslandManager::active_bodies()` (`<= 2,200` awake bodies),
//!   including final settled pose & zeroed motion-pad sync on awake->sleeping transitions.
//! - Dedicated 2-level PLOC `parry::partitioning::Bvh` via [`StaticScene`] for sub-50us
//!   acoustic occlusion probes and shared navigation rasterization.

use crate::ai::blackboard::AI_STATE_DEAD;
use crate::ai::AiWorld;
use crate::aosoa::AoSoAWorld;
use crate::arena::FrameBumpArena;
use crate::entities::EntityRegistry;
use crate::hierarchy::TransformHierarchy;
use crate::static_scene::StaticScene;
#[cfg(all(target_arch = "wasm32", not(target_feature = "atomics")))]
use core::cell::RefCell;
pub use gerry_abi::{
    DynamicShapeSpec, JointPayload, PhysicsQueryBuffer, PhysicsQueryHit, PhysicsQueryRequest,
    StaticBoxColliderDesc, BODY_CONFIG_FLAG_APPLY_DAMPING, BODY_CONFIG_FLAG_APPLY_GRAVITY_SCALE,
    BODY_CONFIG_FLAG_APPLY_GROUPS, BODY_CONFIG_FLAG_CCD, BODY_CONFIG_FLAG_DYNAMIC,
    BODY_CONFIG_FLAG_KINEMATIC_POS, BODY_CONFIG_FLAG_KINEMATIC_VEL, BODY_CONFIG_FLAG_LOCK_ROT_X,
    BODY_CONFIG_FLAG_LOCK_ROT_Y, BODY_CONFIG_FLAG_LOCK_ROT_Z, BODY_CONFIG_FLAG_LOCK_TRANS_Y,
    BODY_CONFIG_FLAG_SENSOR, BODY_CONFIG_FLAG_WAKE, DYNAMIC_SHAPE_BOX, DYNAMIC_SHAPE_CAPSULE,
    DYNAMIC_SHAPE_CYLINDER, DYNAMIC_SHAPE_SPHERE, GAME_EVENT_CAPACITY, GAME_MAX_DYNAMIC_SHAPES,
    GAME_NONE_ENTITY, GCOL_SHAPE_FLAG_PHYS, GCOL_SHAPE_FLAG_SENSOR, GCOL_SHAPE_FLAG_TOGGLEABLE,
    JOINT_FLAG_CONTACTS_ENABLED, JOINT_FLAG_WAKE_BODIES, JOINT_FLAG_WORLD_ANCHOR, JOINT_KIND_FIXED,
    JOINT_KIND_PRISMATIC, JOINT_KIND_REVOLUTE, JOINT_KIND_SPHERICAL, JOINT_KIND_SPRING,
    PHYSICS_QUERY_BOX_CAST, PHYSICS_QUERY_CAPSULE_CAST, PHYSICS_QUERY_HIT_CAP, PHYSICS_QUERY_MAGIC,
    PHYSICS_QUERY_NONE, PHYSICS_QUERY_POINT_PROJECT, PHYSICS_QUERY_RAY_ANY,
    PHYSICS_QUERY_RAY_CLOSEST, PHYSICS_QUERY_REQ_CAP, PHYSICS_QUERY_SPHERE_CAST,
    PHYSICS_QUERY_SPHERE_OVERLAP, PQ_FLAG_DYNAMIC_ONLY, PQ_FLAG_INCLUDE_SENSORS, PQ_FLAG_SOLID,
    PQ_FLAG_STATIC_ONLY, PQ_HIT_DYNAMIC, PQ_HIT_SENSOR, PQ_HIT_STARTED_INSIDE, PQ_HIT_STATIC,
    PQ_HIT_VALID, SHAPE_FLAG_CCD, SHAPE_FLAG_KINEMATIC_POS, SHAPE_FLAG_KINEMATIC_VEL,
    SHAPE_FLAG_LOCK_ROT_X, SHAPE_FLAG_LOCK_ROT_Y, SHAPE_FLAG_LOCK_ROT_Z, SHAPE_FLAG_LOCK_TRANS_Y,
    SHAPE_FLAG_SENSOR, STATIC_MAT_FLOOR, STATIC_MAT_OCCLUSION_WALL, STATIC_MAT_PILLAR,
    STATIC_SCENE_BOX_COUNT,
};
use std::sync::atomic::{AtomicU32, Ordering};
#[cfg(any(not(target_arch = "wasm32"), target_feature = "atomics"))]
use std::sync::Mutex;

/// Deterministic `(cos(angle), sin(angle))` routing through `glam::Vec2::from_angle`,
/// which delegates to `libm::sincosf` whenever `--features deterministic` enables `glam/libm`.
#[inline(always)]
pub(crate) fn det_cos_sin(angle: f32) -> (f32, f32) {
    let v = glam::Vec2::from_angle(angle);
    (v.x, v.y)
}

/// Total Tier-A dynamic rigid bodies registered in Rapier (`10,000`).
pub const TIER_A_RIGID_BODY_COUNT: u32 = 10_000;
/// Maximum pre-allocated `KinematicCharacterController` slots (`64`).
pub const CHAR_POOL_CAP: usize = 64;
/// Maximum pre-allocated impulse joint slots (`256`).
pub const JOINT_POOL_CAP: usize = 256;
/// Pre-allocated recyclable player projectile rigid bodies (`0..64`, zero runtime heap alloc).
pub const PROJECTILE_POOL_COUNT: u32 = 64;
/// Initially awake dynamic rigid bodies (`64..2,000` = `1,936` bodies; total awake `<= 2,000`).
pub const INITIAL_AWAKE_DYNAMIC_COUNT: u32 = 1_936;
/// Initially sleeping dynamic rigid bodies (`2,000..10,000` = `8,000` bodies, wake on impact).
pub const INITIAL_SLEEPING_DYNAMIC_COUNT: u32 =
    TIER_A_RIGID_BODY_COUNT - PROJECTILE_POOL_COUNT - INITIAL_AWAKE_DYNAMIC_COUNT;

/// Builds the canonical 24 static architectural boxes matching `createDefaultStressArenaSpecs()`
/// in `@gerry-engine/renderer-webgpu` to the exact millimeter:
/// - `[0]`: `400m x 2m x 400m` arena ground floor at `y = -1.0` (`top = 0.0`)
/// - `[1..9]`: `8` inner acoustic obstruction pillars (`r = 22m`, `half = [1.1, 4.0, 1.1]`; `#1` at `(22, 4, 0)`)
/// - `[9..17]`: `8` outer monolithic pillars (`r = 46m`, `half = [1.6, 6.0, 1.6]`)
/// - `[17..24]`: `7`-slab Acoustic Occlusion Chamber at `(30, 0, -30)` (`12m x 5.2m x 12m` interior,
///   `0.8m` thick solid North/West/East walls + roof, and `2.6m x 3.4m` doorway aperture on `+Z`).
pub fn build_static_scene_boxes() -> [StaticBoxColliderDesc; STATIC_SCENE_BOX_COUNT] {
    let mut out = [StaticBoxColliderDesc::zeroed(); STATIC_SCENE_BOX_COUNT];

    // 0: Arena Floor (`top = 0.0`)
    out[0] = StaticBoxColliderDesc {
        center: [0.0, -1.0, 0.0],
        half_extents: [200.0, 1.0, 200.0],
        meta: [STATIC_MAT_FLOOR, 0.55],
    };

    // 1..9: Inner ring of 8 acoustic pillars at radius 22.0m (`k = 0` -> `(22.0, 4.0, 0.0)`)
    for k in 0..8 {
        let angle = (k as f32) * (core::f32::consts::TAU / 8.0);
        let (c, s) = det_cos_sin(angle);
        out[1 + k] = StaticBoxColliderDesc {
            center: [c * 22.0, 4.0, s * 22.0],
            half_extents: [1.1, 4.0, 1.1],
            meta: [STATIC_MAT_PILLAR, 0.72],
        };
    }

    // 9..17: Outer ring of 8 monolithic pillars at radius 46.0m
    for k in 0..8 {
        let angle = ((k as f32) + 0.5) * (core::f32::consts::TAU / 8.0);
        let (c, s) = det_cos_sin(angle);
        out[9 + k] = StaticBoxColliderDesc {
            center: [c * 46.0, 6.0, s * 46.0],
            half_extents: [1.6, 6.0, 1.6],
            meta: [STATIC_MAT_PILLAR, 0.76],
        };
    }

    // 17..24: 7-Slab Acoustic Occlusion Chamber centered at `(cx=30.0, cz=-30.0)`
    let cx = 30.0f32;
    let cz = -30.0f32;
    let wall_half_h = 2.6f32;
    let wall_thick_half = 0.4f32;
    let span = 6.4f32;

    // 17: North (-Z) solid wall
    out[17] = StaticBoxColliderDesc {
        center: [cx, wall_half_h, cz - span],
        half_extents: [span + wall_thick_half, wall_half_h, wall_thick_half],
        meta: [STATIC_MAT_OCCLUSION_WALL, 0.94],
    };
    // 18: West (-X) solid wall
    out[18] = StaticBoxColliderDesc {
        center: [cx - span, wall_half_h, cz],
        half_extents: [wall_thick_half, wall_half_h, span - wall_thick_half],
        meta: [STATIC_MAT_OCCLUSION_WALL, 0.94],
    };
    // 19: East (+X) solid wall
    out[19] = StaticBoxColliderDesc {
        center: [cx + span, wall_half_h, cz],
        half_extents: [wall_thick_half, wall_half_h, span - wall_thick_half],
        meta: [STATIC_MAT_OCCLUSION_WALL, 0.94],
    };
    // 20: Front (+Z) doorway left flank
    out[20] = StaticBoxColliderDesc {
        center: [cx - 4.15, wall_half_h, cz + span],
        half_extents: [2.65, wall_half_h, wall_thick_half],
        meta: [STATIC_MAT_OCCLUSION_WALL, 0.94],
    };
    // 21: Front (+Z) doorway right flank
    out[21] = StaticBoxColliderDesc {
        center: [cx + 4.15, wall_half_h, cz + span],
        half_extents: [2.65, wall_half_h, wall_thick_half],
        meta: [STATIC_MAT_OCCLUSION_WALL, 0.94],
    };
    // 22: Front (+Z) doorway top lintel
    out[22] = StaticBoxColliderDesc {
        center: [cx, 4.3, cz + span],
        half_extents: [1.5, 0.9, wall_thick_half],
        meta: [STATIC_MAT_OCCLUSION_WALL, 0.94],
    };
    // 23: Chamber roof slab
    out[23] = StaticBoxColliderDesc {
        center: [cx, 5.55, cz],
        half_extents: [span + wall_thick_half, 0.35, span + wall_thick_half],
        meta: [STATIC_MAT_OCCLUSION_WALL, 0.94],
    };

    out
}

/// Result of a single acoustic raycast against the static occluder BVH.
#[derive(Copy, Clone, Debug, Default)]
pub struct AcousticRayHit {
    pub leaf_id: u32,
    pub toi: f32,
    pub absorption: f32,
    pub is_enclosure_wall: bool,
    pub thickness_m: f32,
    pub tau_m: f32,
}

/// Pre-buffered collision/sensor event emitted by Rapier with zero steady-state allocations.
#[derive(Copy, Clone, Debug, Default)]
pub struct PhysicsCollisionEvent {
    pub started: bool,
    pub is_sensor: bool,
    pub entity_a: u32,
    pub entity_b: u32,
    pub contact_pos: [f32; 3],
    pub impulse_mag: f32,
}

/// Fixed-capacity pre-reserved queue fed by Rapier's `EventHandler` (replaces `ChannelEventCollector`).
#[cfg(all(target_arch = "wasm32", not(target_feature = "atomics")))]
struct SyncEventVec(RefCell<Vec<PhysicsCollisionEvent>>);

#[cfg(all(target_arch = "wasm32", not(target_feature = "atomics")))]
// SAFETY: Single-threaded `wasm32-unknown-unknown` (no `+atomics`) never accesses across threads.
unsafe impl Sync for SyncEventVec {}

/// Zero-allocation bounded collision event collector implementing `rapier::EventHandler` (`&self`).
struct CollisionEventQueue {
    #[cfg(any(not(target_arch = "wasm32"), target_feature = "atomics"))]
    ring: Mutex<Vec<PhysicsCollisionEvent>>,
    #[cfg(all(target_arch = "wasm32", not(target_feature = "atomics")))]
    ring: SyncEventVec,
    dropped: AtomicU32,
}

impl CollisionEventQueue {
    fn new(capacity: usize) -> Self {
        Self {
            #[cfg(any(not(target_arch = "wasm32"), target_feature = "atomics"))]
            ring: Mutex::new(Vec::with_capacity(capacity)),
            #[cfg(all(target_arch = "wasm32", not(target_feature = "atomics")))]
            ring: SyncEventVec(RefCell::new(Vec::with_capacity(capacity))),
            dropped: AtomicU32::new(0),
        }
    }

    #[inline]
    fn clear(&self) {
        #[cfg(any(not(target_arch = "wasm32"), target_feature = "atomics"))]
        if let Ok(mut guard) = self.ring.lock() {
            guard.clear();
        }
        #[cfg(all(target_arch = "wasm32", not(target_feature = "atomics")))]
        {
            self.ring.0.borrow_mut().clear();
        }
        self.dropped.store(0, Ordering::Relaxed);
    }

    #[inline]
    fn push(&self, event: PhysicsCollisionEvent) {
        #[cfg(any(not(target_arch = "wasm32"), target_feature = "atomics"))]
        if let Ok(mut guard) = self.ring.lock() {
            if guard.len() < guard.capacity() {
                guard.push(event);
            } else {
                self.dropped.fetch_add(1, Ordering::Relaxed);
            }
        }
        #[cfg(all(target_arch = "wasm32", not(target_feature = "atomics")))]
        {
            let mut guard = self.ring.0.borrow_mut();
            if guard.len() < guard.capacity() {
                guard.push(event);
            } else {
                self.dropped.fetch_add(1, Ordering::Relaxed);
            }
        }
    }

    #[inline]
    fn drain_into(&self, out: &mut Vec<PhysicsCollisionEvent>) -> u32 {
        #[cfg(any(not(target_arch = "wasm32"), target_feature = "atomics"))]
        if let Ok(mut guard) = self.ring.lock() {
            out.extend(guard.drain(..));
        }
        #[cfg(all(target_arch = "wasm32", not(target_feature = "atomics")))]
        {
            let mut guard = self.ring.0.borrow_mut();
            out.extend(guard.drain(..));
        }
        self.dropped.swap(0, Ordering::Relaxed)
    }
}

/// Exact Kay-Kajiya ray vs axis-aligned box slab intersection (`t in [0, max_toi]`)
/// with explicit parallel-ray slab guard (`Ericson, Real-Time Collision Detection §5.3.3`)
/// so parallel rays grazing just outside a slab never produce false hits.
#[inline(always)]
pub fn ray_intersect_aabb_3d(
    origin: [f32; 3],
    dir: [f32; 3],
    min: [f32; 3],
    max: [f32; 3],
    max_toi: f32,
) -> Option<f32> {
    let mut tmin = 0.0f32;
    let mut tmax = max_toi;

    for a in 0..3 {
        let d = dir[a];
        if d.abs() < 1.0e-8 {
            if origin[a] < min[a] || origin[a] > max[a] {
                return None;
            }
        } else {
            let inv_d = 1.0 / d;
            let mut t1 = (min[a] - origin[a]) * inv_d;
            let mut t2 = (max[a] - origin[a]) * inv_d;
            if t1 > t2 {
                core::mem::swap(&mut t1, &mut t2);
            }
            tmin = tmin.max(t1);
            tmax = tmax.min(t2);
            if tmin > tmax {
                return None;
            }
        }
    }

    Some(tmin)
}

#[inline]
fn sanitize_vec3(v: [f32; 3], fallback: [f32; 3]) -> [f32; 3] {
    [
        if v[0].is_finite() { v[0] } else { fallback[0] },
        if v[1].is_finite() { v[1] } else { fallback[1] },
        if v[2].is_finite() { v[2] } else { fallback[2] },
    ]
}

#[inline]
fn sanitize_quat(q: [f32; 4]) -> [f32; 4] {
    let len_sq = q[0] * q[0] + q[1] * q[1] + q[2] * q[2] + q[3] * q[3];
    if !len_sq.is_finite() || len_sq <= 1.0e-12 {
        return [0.0, 0.0, 0.0, 1.0];
    }
    let inv = 1.0 / len_sq.sqrt();
    [q[0] * inv, q[1] * inv, q[2] * inv, q[3] * inv]
}

/// Evaluates whether a static shape represents an elevated obstacle (pillar/wall/platform)
/// rather than the vast ground slab or a sensor, used for generic non-overlapping stress spawn.
#[cfg(feature = "dim3")]
#[inline]
fn is_spawn_elevating_obstacle(s: &crate::static_scene::StaticShape) -> bool {
    if (s.flags & GCOL_SHAPE_FLAG_PHYS) == 0 || (s.flags & GCOL_SHAPE_FLAG_SENSOR) != 0 {
        return false;
    }
    let span_x = s.aabb_max[0] - s.aabb_min[0];
    let span_z = s.aabb_max[2] - s.aabb_min[2];
    if s.aabb_max[1] <= 0.05 && span_x >= 100.0 && span_z >= 100.0 {
        return false;
    }
    s.aabb_max[1] > 0.05
}

/// Monomorphized Zero-Vtable Physics Solver Trait supporting 3D (`Rapier3DBackend`)
/// and 2D (`Rapier2DBackend`) compilation modes.
pub trait PhysicsBackend {
    /// Resets and populates the `24` static architectural colliders and `10,000` Tier-A dynamic
    /// rigid bodies (`64` pooled projectiles + `1,936` awake + `8,000` sleeping), syncing their
    /// initial poses into `AoSoAWorld` slots `0..10_000`.
    fn init_stress_world(
        &mut self,
        static_boxes: &[StaticBoxColliderDesc; STATIC_SCENE_BOX_COUNT],
        aosoa: &mut AoSoAWorld,
    );

    /// Initializes physics colliders from a unified [`StaticScene`] and reserves `TIER_A_RIGID_BODY_COUNT`
    /// solver slots without populating dynamic bodies.
    fn init_static_scene(&mut self, scene: &StaticScene);

    /// Initializes physics colliders from a unified [`StaticScene`] with an explicit dynamic body capacity.
    fn init_static_scene_with_capacity(&mut self, scene: &StaticScene, dynamic_capacity: usize);

    /// Populates the 10,000 Tier-A stress rigid bodies (64 pooled projectiles, 1,936 awake,
    /// and 8,000 sleeping) over the already-initialized [`StaticScene`], elevating bodies clear of
    /// arbitrary enabled physical obstacle AABBs.
    fn populate_stress_bodies(&mut self, aosoa: &mut AoSoAWorld);

    /// Pre-allocates a dormant pool of `body_capacity` dynamic rigid bodies and builds up to
    /// `GAME_MAX_DYNAMIC_SHAPES` cached `SharedShape` presets for zero-allocation runtime activation.
    fn init_dynamic_body_pool(&mut self, body_capacity: u32, shapes: &[DynamicShapeSpec]);

    /// Activates a pre-allocated pooled body at `(pos, quat)` with cached `shape_id`, zero allocations.
    fn activate_pooled_body(
        &mut self,
        entity_id: u32,
        shape_id: u16,
        pos: [f32; 3],
        quat: [f32; 4],
        collision_events: bool,
        sleeping: bool,
    ) -> bool;

    /// Activates a pre-allocated pooled body at `pool_slot` bound to AoSoA `entity_idx`
    /// (`rb.user_data = entity_idx`), zero heap allocations.
    #[allow(clippy::too_many_arguments)]
    fn activate_pooled_body_for_entity(
        &mut self,
        pool_slot: u32,
        entity_idx: u32,
        shape_id: u16,
        pos: [f32; 3],
        quat: [f32; 4],
        collision_events: bool,
        sleeping: bool,
    ) -> bool;

    /// Deactivates a pooled body, disabling both rigid body and collider without freeing slots.
    fn deactivate_pooled_body(&mut self, entity_id: u32) -> bool;

    /// Moves a pooled rigid body to `(pos, quat)`, optionally waking it.
    fn teleport_pooled_body(
        &mut self,
        entity_id: u32,
        pos: [f32; 3],
        quat: [f32; 4],
        wake: bool,
    ) -> bool;

    /// Sets linear and/or angular velocity on an active pooled rigid body.
    fn set_body_velocity(
        &mut self,
        entity_id: u32,
        linvel: Option<[f32; 3]>,
        angvel: Option<[f32; 3]>,
    ) -> bool;

    /// Applies a linear impulse (at center of mass or world `point`) on a pooled rigid body.
    fn apply_body_impulse(
        &mut self,
        entity_id: u32,
        impulse: [f32; 3],
        point: Option<[f32; 3]>,
    ) -> bool;

    /// Updates world gravity in m/s^2.
    fn set_gravity(&mut self, gravity: [f32; 3]);

    /// Drains buffered collision start/stop events into `out` and returns overflow drop count.
    fn drain_collision_events(&mut self, out: &mut Vec<PhysicsCollisionEvent>) -> u32;

    /// Toggles all toggleable static shapes matching `group_id` in both Rapier and [`StaticScene`],
    /// waking any sleeping dynamic bodies resting on disabled colliders. Returns `true` if nav/state changed.
    fn set_static_group_enabled(&mut self, group_id: u16, enabled: bool, gain_q8: u8) -> bool;

    /// Read-only access to the active [`StaticScene`].
    fn static_scene(&self) -> &StaticScene;

    /// Mutable access to the active [`StaticScene`] (e.g. `take_dirty_aabb()`).
    fn static_scene_mut(&mut self) -> &mut StaticScene;

    /// Active ground plane axes (`[0, 2]` XZ or `[0, 1]` XY).
    fn ground_axes(&self) -> [usize; 2];

    /// Worst-case acoustic rays consumed by a single probe in this scene (`5` for legacy XZ,
    /// `3` for XY, or up to `8` when non-box `tau_mm != 0` materials are present).
    fn acoustic_probe_worst_case_rays(&self) -> u32;

    /// Steps the rigid-body solver by fixed `dt` and copies ONLY awake solver poses
    /// (`IslandManager::active_bodies()`) into `AoSoAWorld`.
    fn step_and_sync_awake(&mut self, dt: f32, aosoa: &mut AoSoAWorld);

    /// Synchronizes AI desired velocities onto active dynamic Rapier rigid bodies (waking
    /// sleeping bodies whose AI commands movement) right before `step_and_sync_awake`.
    fn sync_ai_velocities(
        &mut self,
        aosoa: &AoSoAWorld,
        entities: Option<&EntityRegistry>,
        ai: &AiWorld,
        use_xy: bool,
    );

    /// Fires/recycles one of the 64 pre-allocated dynamic projectile rigid bodies with zero
    /// heap allocations. Returns the recycled projectile's AoSoA `entity_id` (`0..64`).
    fn fire_projectile(
        &mut self,
        origin: [f32; 3],
        velocity: [f32; 3],
        aosoa: &mut AoSoAWorld,
    ) -> u32;

    /// Casts an acoustic occlusion ray against the PLOC `parry::partitioning::Bvh` static occluders.
    fn cast_acoustic_ray(
        &self,
        origin: [f32; 3],
        dir_norm: [f32; 3],
        max_dist: f32,
    ) -> Option<AcousticRayHit>;

    /// Casts an acoustic ray against the active [`StaticScene`], optionally resolving wall
    /// thickness (`Box`: 0 extra, `Hull`: +1, `TriMesh`: <= 3 extra) and returning `(hit, rays_cast)`.
    fn cast_acoustic_ray_with_thickness(
        &self,
        origin: [f32; 3],
        dir_norm: [f32; 3],
        max_dist: f32,
        measure_thickness: bool,
    ) -> (Option<AcousticRayHit>, u32);

    /// Total dynamic rigid bodies currently registered.
    fn total_dynamic_bodies(&self) -> u32;

    /// Number of currently awake (non-sleeping) rigid bodies (`<= 2,200` steady-state).
    fn awake_body_count(&self) -> u32;

    /// Executes batched spatial queries inside `PhysicsQueryBuffer` (`0` heap allocations).
    fn execute_physics_queries(
        &mut self,
        buf: &mut PhysicsQueryBuffer,
        entities: Option<&EntityRegistry>,
        hierarchy: Option<&TransformHierarchy>,
        arena: &mut FrameBumpArena,
        tick: u32,
    ) -> u32;

    /// Single-shot zero-allocation raycast returning surface intersection metadata.
    #[allow(clippy::too_many_arguments)]
    fn raycast_single(
        &mut self,
        origin: [f32; 3],
        dir: [f32; 3],
        max_toi: f32,
        flags: u32,
        groups_u32: u32,
        exclude_entity: u32,
        entities: Option<&EntityRegistry>,
        hierarchy: Option<&TransformHierarchy>,
    ) -> Option<PhysicsQueryHit>;

    /// Updates runtime rigid-body & collider configuration (`GAME_OP_SET_BODY_CONFIG`).
    fn set_body_config(&mut self, pool_slot: u32, aux16: u16, raw_words: [u32; 6]) -> bool;

    /// Attaches a pooled `KinematicCharacterController` (`CHAR_POOL_CAP = 64`) to `pool_slot`.
    #[allow(clippy::too_many_arguments)]
    fn char_create(
        &mut self,
        pool_slot: u32,
        shape_id: u16,
        autostep_max_h: f32,
        autostep_min_w: f32,
        max_slope_rad: f32,
        snap_dist: f32,
        offset_m: f32,
        flags: u32,
    ) -> bool;

    /// Sweeps a pooled `KinematicCharacterController` bound to `pool_slot` by `delta`.
    fn char_move(&mut self, pool_slot: u32, delta: [f32; 3], dt: f32) -> bool;

    /// Detaches any pooled `KinematicCharacterController` bound to `pool_slot`.
    fn char_remove(&mut self, pool_slot: u32) -> bool;

    /// Reads `(world_pos, last_effective_translation, grounded, is_sliding_down_slope)`.
    fn char_state(&self, pool_slot: u32) -> Option<([f32; 3], [f32; 3], bool, bool)>;

    /// Creates an impulse joint (`JOINT_POOL_CAP = 256`) connecting `slot_a` and `slot_b` (`None` = fixed world anchor).
    fn joint_create(
        &mut self,
        joint_slot: u16,
        slot_a: u32,
        slot_b: Option<u32>,
        kind: u8,
        payload: JointPayload,
    ) -> bool;

    /// Configures motors (`flags == 0`) or limits/anchor_b (`flags == 1`) on `joint_slot`.
    fn joint_set_motor(&mut self, joint_slot: u16, flags: u8, raw_words: [u32; 6]) -> bool;

    /// Removes the joint bound to `joint_slot`.
    fn joint_remove(&mut self, joint_slot: u16) -> bool;

    /// Sweeps an unpooled standalone capsule character against enabled fixed solid world geometry.
    #[allow(clippy::too_many_arguments)]
    fn step_capsule_character(
        &mut self,
        center_pos: [f32; 3],
        desired_translation: [f32; 3],
        radius: f32,
        half_height: f32,
        autostep_max_h: f32,
        autostep_min_w: f32,
        snap_to_ground_m: f32,
        dt: f32,
    ) -> ([f32; 3], bool, bool);

    /// Estimates dynamic heap bytes consumed by solver arenas and static geometry.
    fn estimated_heap_bytes(&self) -> u32;

    /// Feeds awake rigid-body poses and velocities into a deterministic 64-bit world hash.
    fn hash_awake_bodies(&self, mix_u32: &mut dyn FnMut(u32));
}

// ============================================================================
// 3D Production Backend: `rapier3d 0.36.1` + `parry3d 0.31.1` PLOC SIMD BVH
// ============================================================================
#[cfg(feature = "dim3")]
pub mod backend_3d {
    use super::*;
    use rapier3d::geometry::ContactPair;
    use rapier3d::pipeline::EventHandler;
    use rapier3d::prelude::*;

    struct ZeroAllocEventHandler3D {
        queue: CollisionEventQueue,
    }

    impl ZeroAllocEventHandler3D {
        fn new(cap: usize) -> Self {
            Self {
                queue: CollisionEventQueue::new(cap),
            }
        }
    }

    impl EventHandler for ZeroAllocEventHandler3D {
        fn handle_collision_event(
            &self,
            bodies: &RigidBodySet,
            colliders: &ColliderSet,
            event: CollisionEvent,
            contact_pair: Option<&ContactPair>,
        ) {
            let (started, h1, h2, flags) = match event {
                CollisionEvent::Started(a, b, f) => (true, a, b, f),
                CollisionEvent::Stopped(a, b, f) => (false, a, b, f),
            };
            let entity_of = |h: ColliderHandle| -> u32 {
                colliders
                    .get(h)
                    .and_then(|c| c.parent())
                    .and_then(|p| bodies.get(p))
                    .map(|rb| {
                        if rb.is_fixed() {
                            GAME_NONE_ENTITY
                        } else {
                            rb.user_data as u32
                        }
                    })
                    .unwrap_or(GAME_NONE_ENTITY)
            };
            let entity_a = entity_of(h1);
            let entity_b = entity_of(h2);
            if entity_a == GAME_NONE_ENTITY && entity_b == GAME_NONE_ENTITY {
                return;
            }

            let mut contact_pos = [0.0f32; 3];
            let mut impulse_mag = 0.0f32;
            if let Some(cp) = contact_pair {
                impulse_mag = cp.total_impulse_magnitude();
                if let Some((_, contact)) = cp.find_deepest_contact() {
                    if let Some(c1) = colliders.get(cp.collider1) {
                        let wp = *c1.position() * contact.local_p1;
                        contact_pos = [wp.x, wp.y, wp.z];
                    }
                }
            } else if let (Some(c1), Some(c2)) = (colliders.get(h1), colliders.get(h2)) {
                let p1 = c1.translation();
                let p2 = c2.translation();
                contact_pos = [
                    0.5 * (p1.x + p2.x),
                    0.5 * (p1.y + p2.y),
                    0.5 * (p1.z + p2.z),
                ];
            }

            self.queue.push(PhysicsCollisionEvent {
                started,
                is_sensor: flags.contains(CollisionEventFlags::SENSOR),
                entity_a,
                entity_b,
                contact_pos,
                impulse_mag,
            });
        }

        fn handle_contact_force_event(
            &self,
            _dt: Real,
            _bodies: &RigidBodySet,
            _colliders: &ColliderSet,
            _contact_pair: &ContactPair,
            _total_force_magnitude: Real,
        ) {
        }

        fn handle_soft_body_tear_event(
            &self,
            _soft_bodies: &SoftBodySet,
            _event: &SoftBodyTearEvent,
        ) {
        }
    }

    #[derive(Clone)]
    struct PooledShape3D {
        shape: SharedShape,
        density: f32,
        friction: f32,
        restitution: f32,
        flags: u8,
        phys_material: u8,
        collision_groups_u32: u32,
    }

    fn build_dynamic_shape_3d(spec: &DynamicShapeSpec) -> PooledShape3D {
        let hx = spec.half_extents[0].max(0.02);
        let hy = spec.half_extents[1].max(0.02);
        let hz = spec.half_extents[2].max(0.02);
        let shape = match spec.kind {
            DYNAMIC_SHAPE_SPHERE => SharedShape::ball(hx),
            DYNAMIC_SHAPE_BOX => SharedShape::cuboid(hx, hy, hz),
            DYNAMIC_SHAPE_CAPSULE => SharedShape::capsule_y(hy, hx),
            DYNAMIC_SHAPE_CYLINDER => SharedShape::cylinder(hy, hx),
            _ => SharedShape::ball(hx),
        };
        PooledShape3D {
            shape,
            density: if spec.density > 0.0 {
                spec.density
            } else {
                1.0
            },
            friction: spec.friction.clamp(0.0, 2.0),
            restitution: spec.restitution.clamp(0.0, 1.0),
            flags: spec.flags,
            phys_material: spec.phys_material,
            collision_groups_u32: spec.collision_groups_u32,
        }
    }

    #[derive(Clone)]
    struct PooledChar3D {
        active: bool,
        shape: SharedShape,
        controller: rapier3d::control::KinematicCharacterController,
        last_translation: [f32; 3],
        grounded: bool,
        sliding_down_slope: bool,
    }

    impl Default for PooledChar3D {
        fn default() -> Self {
            Self {
                active: false,
                shape: SharedShape::capsule_y(0.5, 0.4),
                controller: rapier3d::control::KinematicCharacterController::default(),
                last_translation: [0.0; 3],
                grounded: false,
                sliding_down_slope: false,
            }
        }
    }

    #[derive(Copy, Clone, Default)]
    struct PooledJointSlot3D {
        handle: Option<ImpulseJointHandle>,
        slot_a: u32,
        slot_b: Option<u32>,
        kind: u8,
    }

    #[inline]
    fn groups_from_u32_3d(groups_u32: u32) -> InteractionGroups {
        if groups_u32 == 0 {
            InteractionGroups::default()
        } else {
            let (m, f) = gerry_abi::unpack_collision_groups(groups_u32);
            InteractionGroups::new(
                Group::from_bits_truncate(m as u32),
                Group::from_bits_truncate(f as u32),
                InteractionTestMode::And,
            )
        }
    }

    #[inline]
    fn locked_axes_from_bits_3d(bits: u16) -> LockedAxes {
        let mut locked = LockedAxes::empty();
        if (bits & BODY_CONFIG_FLAG_LOCK_ROT_X) != 0 {
            locked |= LockedAxes::ROTATION_LOCKED_X;
        }
        if (bits & BODY_CONFIG_FLAG_LOCK_ROT_Y) != 0 {
            locked |= LockedAxes::ROTATION_LOCKED_Y;
        }
        if (bits & BODY_CONFIG_FLAG_LOCK_ROT_Z) != 0 {
            locked |= LockedAxes::ROTATION_LOCKED_Z;
        }
        if (bits & BODY_CONFIG_FLAG_LOCK_TRANS_Y) != 0 {
            locked |= LockedAxes::TRANSLATION_LOCKED_Y;
        }
        locked
    }

    pub struct Rapier3DBackend {
        gravity: Vector,
        integration_parameters: IntegrationParameters,
        physics_pipeline: PhysicsPipeline,
        islands: IslandManager,
        broad_phase: BroadPhaseBvh,
        narrow_phase: NarrowPhase,
        bodies: RigidBodySet,
        colliders: ColliderSet,
        impulse_joints: ImpulseJointSet,
        multibody_joints: MultibodyJointSet,
        soft_bodies: SoftBodySet,
        ccd_solver: CCDSolver,
        collision_handler: ZeroAllocEventHandler3D,

        projectile_handles: [RigidBodyHandle; PROJECTILE_POOL_COUNT as usize],
        projectile_cursor: usize,
        pool_handles: Vec<(RigidBodyHandle, ColliderHandle)>,
        dynamic_shapes: Vec<PooledShape3D>,
        static_collider_handles: Vec<Option<ColliderHandle>>,
        wake_scratch: Vec<RigidBodyHandle>,
        fixed_root: RigidBodyHandle,
        total_dynamic: u32,
        has_stepped: bool,
        bp_dirty: bool,
        bp_struct_dirty: bool,
        chars: Vec<PooledChar3D>,
        body_to_char: Vec<u8>,
        joint_slots: Vec<PooledJointSlot3D>,
        active_joint_count: u16,
        /// Reusable pre-allocated scratch buffer capturing pre-step awake body handles
        /// so bodies transitioning awake -> sleeping still sync their final settled pose (0 allocs/tick).
        pre_step_awake: Vec<RigidBodyHandle>,
        /// Bodies that transitioned `awake -> sleeping` on the previous tick; drained at the start
        /// of the next tick to pin `prev = curr`, eliminating permanent 60 Hz sleep jitter!
        just_slept: Vec<u32>,
        box_cast_scratch: SharedShape,

        static_scene: StaticScene,
    }

    impl Rapier3DBackend {
        pub fn new() -> Self {
            let integration_parameters = IntegrationParameters {
                dt: 1.0 / 60.0,
                num_solver_iterations: 4,
                ..Default::default()
            };

            // Start with zero-allocation empty sets so `init_*()` never double-allocates
            // inside the hard-capped 32.0 MiB Wasm linear memory slab!
            Self {
                gravity: Vector::new(0.0, -9.81, 0.0),
                integration_parameters,
                physics_pipeline: PhysicsPipeline::new(),
                islands: IslandManager::new(),
                broad_phase: BroadPhaseBvh::new(),
                narrow_phase: NarrowPhase::new(),
                bodies: RigidBodySet::new(),
                colliders: ColliderSet::new(),
                impulse_joints: ImpulseJointSet::new(),
                multibody_joints: MultibodyJointSet::new(),
                soft_bodies: SoftBodySet::new(),
                ccd_solver: CCDSolver::new(),
                collision_handler: ZeroAllocEventHandler3D::new(GAME_EVENT_CAPACITY),
                projectile_handles: [RigidBodyHandle::invalid(); PROJECTILE_POOL_COUNT as usize],
                projectile_cursor: 0,
                pool_handles: Vec::new(),
                dynamic_shapes: Vec::new(),
                static_collider_handles: Vec::new(),
                wake_scratch: Vec::with_capacity(256),
                fixed_root: RigidBodyHandle::invalid(),
                total_dynamic: 0,
                has_stepped: false,
                bp_dirty: false,
                bp_struct_dirty: false,
                chars: vec![PooledChar3D::default(); CHAR_POOL_CAP],
                body_to_char: Vec::new(),
                joint_slots: vec![PooledJointSlot3D::default(); JOINT_POOL_CAP],
                active_joint_count: 0,
                pre_step_awake: Vec::new(),
                just_slept: Vec::new(),
                box_cast_scratch: SharedShape::cuboid(0.5, 0.5, 0.5),
                static_scene: StaticScene::empty(),
            }
        }

        fn sync_broad_phase_zero_dt(&mut self) {
            let params = IntegrationParameters {
                dt: 0.0,
                ..self.integration_parameters
            };
            self.physics_pipeline.step(
                self.gravity,
                &params,
                &mut self.islands,
                &mut self.broad_phase,
                &mut self.narrow_phase,
                &mut self.bodies,
                &mut self.colliders,
                &mut self.impulse_joints,
                &mut self.multibody_joints,
                &mut self.soft_bodies,
                &mut self.ccd_solver,
                &(),
                &(),
            );
            self.bp_dirty = false;
            self.bp_struct_dirty = false;
            if self.bodies.get(self.fixed_root).is_some() {
                let _ = self.bodies.get_mut(self.fixed_root);
            }
        }

        #[inline]
        fn sync_broad_phase_if_dirty(&mut self) {
            if self.bp_dirty {
                self.sync_broad_phase_zero_dt();
            }
        }

        #[inline]
        #[allow(clippy::too_many_arguments)]
        fn resolve_hit_3d(
            &self,
            col_h: ColliderHandle,
            toi: f32,
            point: [f32; 3],
            normal: [f32; 3],
            started_inside: bool,
            req_index: u32,
            entities: Option<&EntityRegistry>,
        ) -> PhysicsQueryHit {
            let Some(col) = self.colliders.get(col_h) else {
                return PhysicsQueryHit::zeroed();
            };
            let mut flags = PQ_HIT_VALID;
            if col.is_sensor() {
                flags |= PQ_HIT_SENSOR;
            }
            if started_inside {
                flags |= PQ_HIT_STARTED_INSIDE;
            }
            let cg = col.collision_groups();
            let collider_groups = gerry_abi::pack_collision_groups(
                cg.memberships.bits() as u16,
                cg.filter.bits() as u16,
            );
            let (entity_handle, static_shape_idx, material_id, user_flags) =
                if let Some(rb) = col.parent().and_then(|p| self.bodies.get(p)) {
                    if rb.is_fixed() {
                        flags |= PQ_HIT_STATIC;
                        let s_idx = col.user_data as u32;
                        let shape_ref = self.static_scene.shapes().get(s_idx as usize);
                        let mat_id = shape_ref.map_or(0, |s| s.material_id as u32);
                        let uflags = shape_ref.map_or(0, |s| s.flags as u32);
                        (GAME_NONE_ENTITY, s_idx, mat_id, uflags)
                    } else {
                        flags |= PQ_HIT_DYNAMIC;
                        let e_idx = rb.user_data as u32;
                        let handle = entities.map_or(e_idx, |reg| reg.handle_at(e_idx));
                        (handle, u32::MAX, col.user_data as u32, 0)
                    }
                } else {
                    flags |= PQ_HIT_STATIC;
                    (GAME_NONE_ENTITY, col.user_data as u32, 0, 0)
                };
            PhysicsQueryHit {
                entity_handle,
                static_shape_idx,
                toi,
                flags,
                point,
                material_id,
                normal,
                req_index,
                triangle_idx: u32::MAX,
                collider_groups,
                user_flags,
                _reserved: 0,
            }
        }

        #[inline]
        fn exclude_rb_for_entity_3d(
            &self,
            exclude_entity: u32,
            entities: Option<&EntityRegistry>,
        ) -> (Option<RigidBodyHandle>, u32) {
            if exclude_entity == GAME_NONE_ENTITY {
                return (None, u32::MAX);
            }
            if let Some(reg) = entities {
                let Some(idx) = reg.index_of_live(exclude_entity) else {
                    return (None, u32::MAX);
                };
                if let Some(slot) = reg.body_slot(idx) {
                    if let Some(&(rb_h, _)) = self.pool_handles.get(slot as usize) {
                        return (Some(rb_h), idx);
                    }
                }
                return (None, idx);
            }
            (None, exclude_entity)
        }

        #[inline]
        fn wake_body_handle(&mut self, handle: RigidBodyHandle) {
            if let Some(rb) = self.bodies.get_mut(handle) {
                rb.wake_up(true);
            }
            if self.has_stepped {
                self.islands.wake_up(&mut self.bodies, handle, true);
            }
        }

        #[cfg(test)]
        pub fn test_put_body_to_sleep_at(&mut self, entity_id: u32, pos: [f32; 3]) -> bool {
            for (_handle, rb) in self.bodies.iter_mut() {
                if rb.is_dynamic() && (rb.user_data as u32) == entity_id {
                    rb.set_gravity_scale(0.0, false);
                    rb.set_translation(Vector::new(pos[0], pos[1], pos[2]), false);
                    rb.set_linvel(Vector::ZERO, false);
                    rb.set_angvel(Vector::ZERO, false);
                    rb.sleep();
                    return true;
                }
            }
            false
        }

        #[cfg(test)]
        pub fn test_apply_dirty_projectile_state(&mut self, slot: usize) {
            if let Some(rb) = self.bodies.get_mut(self.projectile_handles[slot]) {
                rb.set_rotation(Rotation::from_axis_angle(Vector::Y, 1.25), true);
                rb.add_force(Vector::new(50.0, -25.0, 30.0), true);
                rb.add_torque(Vector::new(10.0, 20.0, 30.0), true);
            }
        }

        #[cfg(test)]
        pub fn test_projectile_rotation_and_force(
            &self,
            slot: usize,
        ) -> ([f32; 4], [f32; 3], [f32; 3]) {
            let rb = self
                .bodies
                .get(self.projectile_handles[slot])
                .expect("proj");
            let r = rb.rotation().to_array();
            let f = rb.user_force();
            let t = rb.user_torque();
            (r, [f.x, f.y, f.z], [t.x, t.y, t.z])
        }

        #[inline]
        fn ensure_fixed_root_3d(&mut self) -> RigidBodyHandle {
            if self.bodies.get(self.fixed_root).is_some() {
                self.fixed_root
            } else {
                let h = self.bodies.insert(
                    RigidBodyBuilder::fixed()
                        .user_data(u32::MAX as u128)
                        .build(),
                );
                self.fixed_root = h;
                h
            }
        }

        #[cfg(test)]
        pub fn test_is_body_sleeping(&self, entity_id: u32) -> Option<bool> {
            for (_, rb) in self.bodies.iter() {
                if rb.is_dynamic() && (rb.user_data as u32) == entity_id {
                    return Some(rb.is_sleeping());
                }
            }
            None
        }
    }

    impl Default for Rapier3DBackend {
        fn default() -> Self {
            Self::new()
        }
    }

    impl PhysicsBackend for Rapier3DBackend {
        fn init_stress_world(
            &mut self,
            static_boxes: &[StaticBoxColliderDesc; STATIC_SCENE_BOX_COUNT],
            aosoa: &mut AoSoAWorld,
        ) {
            let scene = StaticScene::from_default_boxes(static_boxes);
            self.init_static_scene_with_capacity(&scene, TIER_A_RIGID_BODY_COUNT as usize);
            self.populate_stress_bodies(aosoa);
        }

        fn init_static_scene(&mut self, scene: &StaticScene) {
            self.init_static_scene_with_capacity(scene, TIER_A_RIGID_BODY_COUNT as usize);
        }

        fn init_static_scene_with_capacity(
            &mut self,
            scene: &StaticScene,
            dynamic_capacity: usize,
        ) {
            let dyn_cap = dynamic_capacity.min(TIER_A_RIGID_BODY_COUNT as usize);
            let cap = dyn_cap + scene.shape_count() + 32;
            // CRITICAL 32 MiB FIXED-MEMORY GUARD: Drop existing populated solver arenas BEFORE
            // allocating fresh `with_capacity(cap)` slabs (Rust evaluates RHS before dropping LHS).
            self.islands = IslandManager::new();
            self.broad_phase = BroadPhaseBvh::new();
            self.narrow_phase = NarrowPhase::new();
            self.bodies = RigidBodySet::new();
            self.colliders = ColliderSet::new();
            self.impulse_joints = ImpulseJointSet::new();
            self.multibody_joints = MultibodyJointSet::new();
            self.soft_bodies = SoftBodySet::new();
            self.ccd_solver = CCDSolver::new();
            self.pool_handles.clear();
            self.dynamic_shapes.clear();
            self.collision_handler.queue.clear();
            self.total_dynamic = 0;
            self.bp_dirty = false;
            self.bp_struct_dirty = false;
            for c in &mut self.chars {
                *c = PooledChar3D::default();
            }
            self.body_to_char.clear();
            for j in &mut self.joint_slots {
                *j = PooledJointSlot3D::default();
            }
            self.active_joint_count = 0;
            self.fixed_root = RigidBodyHandle::invalid();

            self.bodies = RigidBodySet::with_capacity(cap);
            self.colliders = ColliderSet::with_capacity(cap);
            self.projectile_handles = [RigidBodyHandle::invalid(); PROJECTILE_POOL_COUNT as usize];
            self.projectile_cursor = 0;
            self.has_stepped = false;
            self.pre_step_awake.clear();
            if self.pre_step_awake.capacity() < dyn_cap {
                self.pre_step_awake.reserve_exact(dyn_cap);
            }
            self.just_slept.clear();
            if self.just_slept.capacity() < dyn_cap {
                self.just_slept.reserve_exact(dyn_cap);
            }

            self.static_scene = scene.clone();
            self.static_collider_handles.clear();
            self.static_collider_handles
                .resize(scene.shape_count(), None);

            let fixed_root = self.bodies.insert(
                RigidBodyBuilder::fixed()
                    .user_data(u32::MAX as u128)
                    .build(),
            );
            self.fixed_root = fixed_root;

            for (idx, shape) in scene.shapes().iter().enumerate() {
                let is_phys = (shape.flags & GCOL_SHAPE_FLAG_PHYS) != 0;
                let is_sensor = (shape.flags & GCOL_SHAPE_FLAG_SENSOR) != 0;
                if !is_phys && !is_sensor {
                    continue;
                }
                let mat = scene.material(shape.material_id);
                let enabled = scene.is_shape_enabled(idx);
                let mut builder = ColliderBuilder::new(shape.rapier_shape().clone())
                    .position(shape.rapier_pose())
                    .friction(mat.friction)
                    .restitution(mat.restitution)
                    .sensor(is_sensor)
                    .enabled(enabled)
                    .user_data(idx as u128);
                if is_sensor {
                    builder = builder.active_events(ActiveEvents::COLLISION_EVENTS);
                }
                let col = builder.build();
                let ch = self
                    .colliders
                    .insert_with_parent(col, fixed_root, &mut self.bodies);
                self.static_collider_handles[idx] = Some(ch);
            }
            self.sync_broad_phase_zero_dt();
        }

        fn populate_stress_bodies(&mut self, aosoa: &mut AoSoAWorld) {
            let ball_shape = SharedShape::ball(0.45);
            let box_shape = SharedShape::cuboid(0.42, 0.42, 0.42);
            let proj_shape = SharedShape::ball(0.30);

            // 2A. Entities 0..64: Pre-allocated Pooled Player Projectiles (asleep & hidden until fired)
            for p_idx in 0..PROJECTILE_POOL_COUNT {
                let parked_pos = [-100.0 + (p_idx as f32) * 2.0, -50.0, -100.0];
                let rb = RigidBodyBuilder::dynamic()
                    .translation(Vector::new(parked_pos[0], parked_pos[1], parked_pos[2]))
                    .ccd_enabled(true)
                    .gravity_scale(0.35)
                    .sleeping(true)
                    .user_data(p_idx as u128)
                    .build();
                let h = self.bodies.insert(rb);
                let col = ColliderBuilder::new(proj_shape.clone())
                    .density(3.5)
                    .restitution(0.65)
                    .friction(0.3)
                    .build();
                self.colliders.insert_with_parent(col, h, &mut self.bodies);
                self.projectile_handles[p_idx as usize] = h;

                aosoa.spawn_entity_at(
                    p_idx,
                    parked_pos,
                    [0.0, 0.0, 0.0, 1.0],
                    0.30,
                    0.45,
                    [0.0; 3],
                    0.0,
                    31,    // Projectile cohort bucket
                    false, // Not renderable until fired
                );
            }

            // 2B. Entities 64..2,000: `1,936` Active Awake Dynamic Bodies (`<= 2,200` awake budget!)
            let awake_start = PROJECTILE_POOL_COUNT;
            let awake_end = PROJECTILE_POOL_COUNT + INITIAL_AWAKE_DYNAMIC_COUNT;
            let scene_shapes = self.static_scene.shapes();
            for entity_id in awake_start..awake_end {
                let local = entity_id - awake_start;
                let gx = (local % 44) as f32 - 21.5;
                let gz = (local / 44) as f32 - 21.5;
                let jitter = ((local.wrapping_mul(2_654_435_761)) & 0xFF) as f32 * (1.0 / 255.0);
                let px = gx * 1.75 + (jitter - 0.5) * 0.24;
                let pz = gz * 1.75 + (0.5 - jitter) * 0.24;

                let is_sphere = (local & 1) == 0;
                let body_half = if is_sphere { 0.45 } else { 0.42 };
                let clear_pad = body_half + 0.15;
                let mut base_y = 1.6f32;
                for (s_idx, s) in scene_shapes.iter().enumerate() {
                    if !self.static_scene.is_shape_enabled(s_idx) || !is_spawn_elevating_obstacle(s)
                    {
                        continue;
                    }
                    let min_x = s.aabb_min[0] - clear_pad;
                    let max_x = s.aabb_max[0] + clear_pad;
                    let min_z = s.aabb_min[2] - clear_pad;
                    let max_z = s.aabb_max[2] + clear_pad;
                    if px > min_x && px < max_x && pz > min_z && pz < max_z {
                        let roof_clearance = s.aabb_max[1] + clear_pad + 0.10;
                        if roof_clearance > base_y {
                            base_y = roof_clearance;
                        }
                    }
                }
                let py = base_y + ((local % 6) as f32) * 1.15;
                let bucket_id = (local & 3) as u8;

                let rb = RigidBodyBuilder::dynamic()
                    .translation(Vector::new(px, py, pz))
                    .linvel(Vector::new((jitter - 0.5) * 1.5, 0.0, (0.5 - jitter) * 1.5))
                    .linear_damping(0.15)
                    .angular_damping(0.20)
                    .user_data(entity_id as u128)
                    .build();
                let h = self.bodies.insert(rb);
                let shape = if is_sphere {
                    ball_shape.clone()
                } else {
                    box_shape.clone()
                };
                let col = ColliderBuilder::new(shape)
                    .density(1.0)
                    .restitution(0.42)
                    .friction(0.55)
                    .build();
                self.colliders.insert_with_parent(col, h, &mut self.bodies);

                let bound_r = if is_sphere { 0.60 } else { 0.90 };
                aosoa.spawn_entity_at(
                    entity_id,
                    [px, py, pz],
                    [0.0, 0.0, 0.0, 1.0],
                    0.85,
                    bound_r,
                    [0.0; 3],
                    0.0,
                    bucket_id,
                    true,
                );
            }

            // 2C. Entities 2,000..10,000: `8,000` Island-Sleeping Destructible Target Bodies
            for entity_id in awake_end..TIER_A_RIGID_BODY_COUNT {
                let local = entity_id - awake_end; // 0..8,000
                let col_idx = local % 100;
                let row_idx = local / 100; // 0..80
                let px = (col_idx as f32 - 49.5) * 2.40;
                let pz = if row_idx < 40 {
                    -125.0 + (row_idx as f32) * 2.00
                } else {
                    45.0 + ((row_idx - 40) as f32) * 2.00
                };
                let py = 2.5 + ((local % 8) as f32) * 2.0;

                let bucket_id = 4 + ((local & 3) as u8);
                let rb = RigidBodyBuilder::dynamic()
                    .translation(Vector::new(px, py, pz))
                    .sleeping(true)
                    .user_data(entity_id as u128)
                    .build();
                let h = self.bodies.insert(rb);
                let col = ColliderBuilder::new(box_shape.clone())
                    .density(1.2)
                    .restitution(0.25)
                    .friction(0.70)
                    .build();
                self.colliders.insert_with_parent(col, h, &mut self.bodies);

                aosoa.spawn_entity_at(
                    entity_id,
                    [px, py, pz],
                    [0.0, 0.0, 0.0, 1.0],
                    0.84,
                    0.90,
                    [0.0; 3],
                    0.0,
                    bucket_id,
                    true,
                );
            }

            self.total_dynamic = TIER_A_RIGID_BODY_COUNT;
            self.sync_broad_phase_zero_dt();
        }

        fn init_dynamic_body_pool(&mut self, body_capacity: u32, shapes: &[DynamicShapeSpec]) {
            let cap = (body_capacity as usize).min(TIER_A_RIGID_BODY_COUNT as usize);
            self.dynamic_shapes.clear();
            let count = shapes.len().min(GAME_MAX_DYNAMIC_SHAPES);
            if count == 0 {
                self.dynamic_shapes.push(PooledShape3D {
                    shape: SharedShape::ball(0.45),
                    density: 1.0,
                    friction: 0.55,
                    restitution: 0.35,
                    flags: 0,
                    phys_material: 0,
                    collision_groups_u32: 0,
                });
            } else {
                self.dynamic_shapes.reserve(count);
                for s in &shapes[..count] {
                    self.dynamic_shapes.push(build_dynamic_shape_3d(s));
                }
            }

            self.pool_handles.clear();
            self.pool_handles.reserve(cap);
            self.body_to_char.clear();
            self.body_to_char.resize(cap, u8::MAX);
            for c in &mut self.chars {
                *c = PooledChar3D::default();
            }
            for j in &mut self.joint_slots {
                *j = PooledJointSlot3D::default();
            }
            self.active_joint_count = 0;
            let default_entry = self.dynamic_shapes[0].clone();
            for entity_id in 0..cap {
                let parked = Vector::new(0.0, -500.0 - (entity_id as f32) * 2.0, 0.0);
                let rb = RigidBodyBuilder::dynamic()
                    .translation(parked)
                    .enabled(false)
                    .sleeping(true)
                    .user_data(entity_id as u128)
                    .build();
                let rb_h = self.bodies.insert(rb);
                let col = ColliderBuilder::new(default_entry.shape.clone())
                    .density(default_entry.density)
                    .friction(default_entry.friction)
                    .restitution(default_entry.restitution)
                    .enabled(false)
                    .build();
                let col_h = self
                    .colliders
                    .insert_with_parent(col, rb_h, &mut self.bodies);
                self.pool_handles.push((rb_h, col_h));
            }
            self.total_dynamic = cap as u32;
        }

        fn activate_pooled_body(
            &mut self,
            entity_id: u32,
            shape_id: u16,
            pos: [f32; 3],
            quat: [f32; 4],
            collision_events: bool,
            sleeping: bool,
        ) -> bool {
            self.activate_pooled_body_for_entity(
                entity_id,
                entity_id,
                shape_id,
                pos,
                quat,
                collision_events,
                sleeping,
            )
        }

        fn activate_pooled_body_for_entity(
            &mut self,
            pool_slot: u32,
            entity_idx: u32,
            shape_id: u16,
            pos: [f32; 3],
            quat: [f32; 4],
            collision_events: bool,
            sleeping: bool,
        ) -> bool {
            let Some(&(rb_h, col_h)) = self.pool_handles.get(pool_slot as usize) else {
                return false;
            };
            let s_idx = shape_id as usize;
            if s_idx >= self.dynamic_shapes.len() {
                return false;
            }
            let entry = &self.dynamic_shapes[s_idx];
            let sflags = entry.flags;
            let is_sensor = (sflags & SHAPE_FLAG_SENSOR) != 0;
            let new_groups = groups_from_u32_3d(entry.collision_groups_u32);
            if let Some(col) = self.colliders.get_mut(col_h) {
                col.set_shape(entry.shape.clone());
                col.set_density(entry.density);
                col.set_friction(entry.friction);
                col.set_restitution(entry.restitution);
                col.set_sensor(is_sensor);
                if col.collision_groups() != new_groups {
                    col.set_collision_groups(new_groups);
                }
                col.user_data = entry.phys_material as u128;
                col.set_active_events(if collision_events || is_sensor {
                    ActiveEvents::COLLISION_EVENTS
                } else {
                    ActiveEvents::empty()
                });
                col.set_enabled(true);
            }

            let safe_p = sanitize_vec3(pos, [0.0, 2.0, 0.0]);
            let safe_q = sanitize_quat(quat);
            let body_type = if (sflags & SHAPE_FLAG_KINEMATIC_POS) != 0 {
                RigidBodyType::KinematicPositionBased
            } else if (sflags & SHAPE_FLAG_KINEMATIC_VEL) != 0 {
                RigidBodyType::KinematicVelocityBased
            } else {
                RigidBodyType::Dynamic
            };
            let ccd = (sflags & SHAPE_FLAG_CCD) != 0;
            let locked = locked_axes_from_bits_3d(sflags as u16);
            if let Some(rb) = self.bodies.get_mut(rb_h) {
                rb.user_data = entity_idx as u128;
                rb.set_body_type(body_type, false);
                rb.enable_ccd(ccd);
                rb.set_locked_axes(locked, false);
                rb.set_linear_damping(0.0);
                rb.set_angular_damping(0.0);
                rb.set_gravity_scale(1.0, false);
                rb.set_enabled(true);
                rb.set_translation(Vector::new(safe_p[0], safe_p[1], safe_p[2]), !sleeping);
                rb.set_rotation(
                    Rotation::from_xyzw(safe_q[0], safe_q[1], safe_q[2], safe_q[3]),
                    !sleeping,
                );
                rb.set_linvel(Vector::ZERO, false);
                rb.set_angvel(Vector::ZERO, false);
                rb.reset_forces(false);
                rb.reset_torques(false);
                if sleeping && body_type == RigidBodyType::Dynamic {
                    rb.sleep();
                } else {
                    rb.wake_up(true);
                }
            }
            self.bp_dirty = true;
            self.bp_struct_dirty = true;
            true
        }

        fn deactivate_pooled_body(&mut self, entity_id: u32) -> bool {
            let Some(&(rb_h, col_h)) = self.pool_handles.get(entity_id as usize) else {
                return false;
            };
            if let Some(&c_idx) = self.body_to_char.get(entity_id as usize) {
                if (c_idx as usize) < CHAR_POOL_CAP {
                    self.chars[c_idx as usize] = PooledChar3D::default();
                    self.body_to_char[entity_id as usize] = u8::MAX;
                }
            }
            if self.active_joint_count > 0 {
                for j_slot in &mut self.joint_slots {
                    if j_slot.slot_a == entity_id || j_slot.slot_b == Some(entity_id) {
                        if let Some(jh) = j_slot.handle.take() {
                            self.impulse_joints.remove(jh, false);
                            self.active_joint_count = self.active_joint_count.saturating_sub(1);
                        }
                        *j_slot = PooledJointSlot3D::default();
                    }
                }
            }
            if let Some(col) = self.colliders.get_mut(col_h) {
                col.set_active_events(ActiveEvents::empty());
                col.set_sensor(false);
                col.set_enabled(false);
            }
            if let Some(rb) = self.bodies.get_mut(rb_h) {
                rb.user_data = GAME_NONE_ENTITY as u128;
                rb.set_body_type(RigidBodyType::Dynamic, false);
                rb.enable_ccd(false);
                rb.set_locked_axes(LockedAxes::empty(), false);
                rb.set_linvel(Vector::ZERO, false);
                rb.set_angvel(Vector::ZERO, false);
                rb.reset_forces(false);
                rb.reset_torques(false);
                rb.set_translation(
                    Vector::new(0.0, -500.0 - (entity_id as f32) * 2.0, 0.0),
                    false,
                );
                rb.sleep();
                rb.set_enabled(false);
            }
            self.bp_dirty = true;
            self.bp_struct_dirty = true;
            true
        }

        fn teleport_pooled_body(
            &mut self,
            entity_id: u32,
            pos: [f32; 3],
            quat: [f32; 4],
            wake: bool,
        ) -> bool {
            let Some(&(rb_h, _)) = self.pool_handles.get(entity_id as usize) else {
                return false;
            };
            let safe_p = sanitize_vec3(pos, [0.0, 2.0, 0.0]);
            let safe_q = sanitize_quat(quat);
            if let Some(rb) = self.bodies.get_mut(rb_h) {
                rb.set_translation(Vector::new(safe_p[0], safe_p[1], safe_p[2]), wake);
                rb.set_rotation(
                    Rotation::from_xyzw(safe_q[0], safe_q[1], safe_q[2], safe_q[3]),
                    wake,
                );
                if wake {
                    rb.wake_up(true);
                }
                self.bp_dirty = true;
                self.bp_struct_dirty = true;
                true
            } else {
                false
            }
        }

        fn set_body_velocity(
            &mut self,
            entity_id: u32,
            linvel: Option<[f32; 3]>,
            angvel: Option<[f32; 3]>,
        ) -> bool {
            let Some(&(rb_h, _)) = self.pool_handles.get(entity_id as usize) else {
                return false;
            };
            let Some(rb) = self.bodies.get_mut(rb_h) else {
                return false;
            };
            if let Some(lv) = linvel {
                let sv = sanitize_vec3(lv, [0.0; 3]);
                rb.set_linvel(Vector::new(sv[0], sv[1], sv[2]), true);
            }
            if let Some(av) = angvel {
                let sa = sanitize_vec3(av, [0.0; 3]);
                rb.set_angvel(Vector::new(sa[0], sa[1], sa[2]), true);
            }
            true
        }

        fn apply_body_impulse(
            &mut self,
            entity_id: u32,
            impulse: [f32; 3],
            point: Option<[f32; 3]>,
        ) -> bool {
            let Some(&(rb_h, _)) = self.pool_handles.get(entity_id as usize) else {
                return false;
            };
            let Some(rb) = self.bodies.get_mut(rb_h) else {
                return false;
            };
            let si = sanitize_vec3(impulse, [0.0; 3]);
            let imp = Vector::new(si[0], si[1], si[2]);
            if let Some(pt) = point {
                let sp = sanitize_vec3(pt, [0.0; 3]);
                rb.apply_impulse_at_point(imp, Vector::new(sp[0], sp[1], sp[2]), true);
            } else {
                rb.apply_impulse(imp, true);
            }
            true
        }

        fn set_gravity(&mut self, gravity: [f32; 3]) {
            let sg = sanitize_vec3(gravity, [0.0, -9.81, 0.0]);
            self.gravity = Vector::new(sg[0], sg[1], sg[2]);
        }

        fn drain_collision_events(&mut self, out: &mut Vec<PhysicsCollisionEvent>) -> u32 {
            self.collision_handler.queue.drain_into(out)
        }

        fn set_static_group_enabled(&mut self, group_id: u16, enabled: bool, gain_q8: u8) -> bool {
            let changed = self
                .static_scene
                .set_group_state(group_id, enabled, gain_q8);
            if group_id == 0 {
                return false;
            }
            self.wake_scratch.clear();
            let shape_count = self.static_scene.shape_count();
            for idx in 0..shape_count {
                let s = &self.static_scene.shapes()[idx];
                if s.group_id != group_id {
                    continue;
                }
                let Some(ch) = self.static_collider_handles.get(idx).copied().flatten() else {
                    continue;
                };
                if !enabled {
                    for cp in self.narrow_phase.contact_pairs_with(ch) {
                        for h in [cp.collider1, cp.collider2] {
                            if h == ch {
                                continue;
                            }
                            if let Some(col) = self.colliders.get(h) {
                                if let Some(parent) = col.parent() {
                                    if let Some(rb) = self.bodies.get(parent) {
                                        if rb.is_dynamic() && rb.is_sleeping() {
                                            self.wake_scratch.push(parent);
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
                if let Some(col) = self.colliders.get_mut(ch) {
                    col.set_enabled(enabled);
                }
            }
            for i in 0..self.wake_scratch.len() {
                let h = self.wake_scratch[i];
                self.wake_body_handle(h);
            }
            self.wake_scratch.clear();
            self.bp_dirty = true;
            self.bp_struct_dirty = true;
            changed
        }

        #[inline]
        fn static_scene(&self) -> &StaticScene {
            &self.static_scene
        }

        #[inline]
        fn static_scene_mut(&mut self) -> &mut StaticScene {
            &mut self.static_scene
        }

        #[inline]
        fn ground_axes(&self) -> [usize; 2] {
            self.static_scene.ground_axes()
        }

        #[inline]
        fn acoustic_probe_worst_case_rays(&self) -> u32 {
            if self.static_scene.has_non_box_thickness_materials() {
                8
            } else {
                5
            }
        }

        #[inline(never)]
        fn step_and_sync_awake(&mut self, dt: f32, aosoa: &mut AoSoAWorld) {
            self.integration_parameters.dt = dt;

            // 0. Pin `prev = curr` for bodies that transitioned `awake -> sleeping` on the prior
            //    tick so settled sleeping bodies never jitter-oscillate under 120Hz+ `alpha` lerp.
            for entity_id in self.just_slept.drain(..) {
                aosoa.snapshot_curr_to_prev_single(entity_id);
            }

            // 1. Capture pre-step awake body handles & snapshot `curr -> prev` (`<= 2,200`, 0 allocs)
            self.pre_step_awake.clear();
            self.pre_step_awake.extend(self.islands.active_bodies());
            for &handle in &self.pre_step_awake {
                if let Some(rb) = self.bodies.get(handle) {
                    if !rb.is_enabled() || rb.is_fixed() {
                        continue;
                    }
                    let entity_id = rb.user_data as u32;
                    if entity_id != u32::MAX {
                        aosoa.snapshot_curr_to_prev_single(entity_id);
                    }
                }
            }

            // 2. Step Rapier 0.36.1 SIMD128 pipeline
            self.physics_pipeline.step(
                self.gravity,
                &self.integration_parameters,
                &mut self.islands,
                &mut self.broad_phase,
                &mut self.narrow_phase,
                &mut self.bodies,
                &mut self.colliders,
                &mut self.impulse_joints,
                &mut self.multibody_joints,
                &mut self.soft_bodies,
                &mut self.ccd_solver,
                &(),
                &self.collision_handler,
            );
            self.has_stepped = true;
            self.bp_dirty = false;
            self.bp_struct_dirty = false;

            // 3. Pull solved poses for all post-step awake bodies (`O(N_awake)`)
            for handle in self.islands.active_bodies() {
                if let Some(rb) = self.bodies.get(handle) {
                    if !rb.is_enabled() || rb.is_fixed() {
                        continue;
                    }
                    let entity_id = rb.user_data as u32;
                    if entity_id == u32::MAX {
                        continue;
                    }
                    let t = rb.translation();
                    let r = rb.rotation().to_array();
                    let lv = rb.linvel();
                    let speed_pad = (lv.length() * dt).min(2.5);
                    aosoa.write_awake_pose(entity_id, [t.x, t.y, t.z], r, speed_pad);
                }
            }

            // 4. Sync final settled pose & zero `speed_pad` for bodies that transitioned awake -> sleeping
            // during this step, and enqueue them in `just_slept` so `prev` pins to `curr` next tick.
            for &handle in &self.pre_step_awake {
                if let Some(rb) = self.bodies.get(handle) {
                    if rb.is_enabled() && rb.is_sleeping() {
                        let entity_id = rb.user_data as u32;
                        if entity_id == u32::MAX {
                            continue;
                        }
                        let t = rb.translation();
                        let r = rb.rotation().to_array();
                        aosoa.write_awake_pose(entity_id, [t.x, t.y, t.z], r, 0.0);
                        self.just_slept.push(entity_id);
                    }
                }
            }
        }

        #[inline(never)]
        fn sync_ai_velocities(
            &mut self,
            aosoa: &AoSoAWorld,
            entities: Option<&EntityRegistry>,
            ai: &AiWorld,
            use_xy: bool,
        ) {
            let Some(reg) = entities else {
                return;
            };
            ai.factions.mask_ai_active.for_each_entity(|eid| {
                let Some(slot) = reg.body_slot(eid) else {
                    return;
                };
                let Some(&(rb_h, _)) = self.pool_handles.get(slot as usize) else {
                    return;
                };
                let Some(rb) = self.bodies.get_mut(rb_h) else {
                    return;
                };
                if !rb.is_enabled() || !rb.is_dynamic() {
                    return;
                }
                let idx = eid as usize;
                if ai.hot.state[idx] == AI_STATE_DEAD {
                    if rb.linvel().length_squared() > 1.0e-4 {
                        rb.set_linvel(Vector::ZERO, false);
                    }
                    return;
                }
                let c = idx >> 2;
                let l = idx & 3;
                let m = &aosoa.motion[c];
                let dv = ai.hot.desired_vel(idx);
                let mut vx = m.vel_x[l];
                let mut vz = if use_xy { m.vel_y[l] } else { m.vel_z[l] };
                if vx == 0.0 && vz == 0.0 && (dv[0] != 0.0 || dv[1] != 0.0) {
                    vx = dv[0];
                    vz = dv[1];
                }
                let wake = (vx * vx + vz * vz) > 1.0e-4;
                if !wake && rb.is_sleeping() {
                    return;
                }
                let cur_y = rb.linvel().y;
                let target_v = if use_xy {
                    Vector::new(vx, vz, 0.0)
                } else {
                    Vector::new(vx, cur_y, vz)
                };
                if (rb.linvel() - target_v).length_squared() > 1.0e-6 || wake {
                    rb.set_linvel(target_v, wake);
                }
            });
        }

        fn fire_projectile(
            &mut self,
            origin: [f32; 3],
            velocity: [f32; 3],
            aosoa: &mut AoSoAWorld,
        ) -> u32 {
            let slot = self.projectile_cursor % (PROJECTILE_POOL_COUNT as usize);
            self.projectile_cursor = self.projectile_cursor.wrapping_add(1);
            let handle = self.projectile_handles[slot];
            let entity_id = slot as u32;

            let safe_origin = sanitize_vec3(origin, [0.0, 2.0, 0.0]);
            let safe_vel = sanitize_vec3(velocity, [0.0; 3]);

            if let Some(rb) = self.bodies.get_mut(handle) {
                rb.set_translation(
                    Vector::new(safe_origin[0], safe_origin[1], safe_origin[2]),
                    true,
                );
                rb.set_rotation(Default::default(), true);
                rb.set_linvel(Vector::new(safe_vel[0], safe_vel[1], safe_vel[2]), true);
                rb.set_angvel(Vector::ZERO, true);
                rb.reset_forces(false);
                rb.reset_torques(false);
                rb.wake_up(true);
            }
            aosoa.teleport_entity(entity_id, safe_origin, [0.0, 0.0, 0.0, 1.0], true);
            entity_id
        }

        #[inline]
        fn cast_acoustic_ray(
            &self,
            origin: [f32; 3],
            dir_norm: [f32; 3],
            max_dist: f32,
        ) -> Option<AcousticRayHit> {
            self.static_scene
                .cast_acoustic_ray_with_thickness(origin, dir_norm, max_dist, true)
                .0
        }

        #[inline]
        fn cast_acoustic_ray_with_thickness(
            &self,
            origin: [f32; 3],
            dir_norm: [f32; 3],
            max_dist: f32,
            measure_thickness: bool,
        ) -> (Option<AcousticRayHit>, u32) {
            self.static_scene.cast_acoustic_ray_with_thickness(
                origin,
                dir_norm,
                max_dist,
                measure_thickness,
            )
        }

        #[inline]
        fn total_dynamic_bodies(&self) -> u32 {
            self.total_dynamic
        }

        #[inline]
        fn awake_body_count(&self) -> u32 {
            if self.has_stepped {
                self.islands.num_active_bodies() as u32
            } else {
                self.bodies
                    .iter()
                    .filter(|(_, rb)| rb.is_dynamic() && !rb.is_sleeping())
                    .count() as u32
            }
        }

        fn execute_physics_queries(
            &mut self,
            buf: &mut PhysicsQueryBuffer,
            entities: Option<&EntityRegistry>,
            hierarchy: Option<&TransformHierarchy>,
            arena: &mut FrameBumpArena,
            tick: u32,
        ) -> u32 {
            self.sync_broad_phase_if_dirty();
            if buf.header.magic != PHYSICS_QUERY_MAGIC
                || buf.header.abi_version != gerry_abi::GERRY_ABI_VERSION
            {
                buf.header.hit_count = 0;
                buf.header.dropped_hits = 0;
                buf.header.req_cap = PHYSICS_QUERY_REQ_CAP as u32;
                buf.header.hit_cap = PHYSICS_QUERY_HIT_CAP as u32;
                buf.header.tick = tick;
                return 0;
            }
            let req_count = (buf.header.req_count as usize).min(PHYSICS_QUERY_REQ_CAP);
            buf.header.req_cap = PHYSICS_QUERY_REQ_CAP as u32;
            buf.header.hit_cap = PHYSICS_QUERY_HIT_CAP as u32;
            buf.header.hit_count = 0;
            buf.header.dropped_hits = 0;
            buf.header.tick = tick;

            let mut hit_written = 0usize;
            let mut dropped = 0u32;

            for req_idx in 0..req_count {
                let req = buf.requests[req_idx];
                if req.kind == PHYSICS_QUERY_NONE {
                    continue;
                }
                if req.kind == PHYSICS_QUERY_BOX_CAST {
                    let hx = req.shape_extents[0].max(1.0e-4);
                    let hy = req.shape_extents[1].max(1.0e-4);
                    let hz = req.shape_extents[2].max(1.0e-4);
                    if let Some(cub) = self.box_cast_scratch.make_mut().as_cuboid_mut() {
                        cub.half_extents = Vector::new(hx, hy, hz);
                    }
                }
                let dyn_only = (req.flags & PQ_FLAG_DYNAMIC_ONLY) != 0;
                let (rb_excl, exclude_idx) =
                    self.exclude_rb_for_entity_3d(req.exclude_entity, entities);
                let pred = |_: ColliderHandle, co: &Collider| -> bool {
                    if !co.is_enabled() {
                        return false;
                    }
                    if let Some(p) = co.parent() {
                        if let Some(rb) = self.bodies.get(p) {
                            if dyn_only
                                && (rb.is_fixed()
                                    || (rb.is_kinematic()
                                        && co.collision_groups().filter == Group::NONE))
                            {
                                return false;
                            }
                            if exclude_idx != u32::MAX && !rb.is_fixed() {
                                let e_idx = rb.user_data as u32;
                                if e_idx == exclude_idx
                                    || hierarchy
                                        .is_some_and(|h| h.is_descendant_of(e_idx, exclude_idx))
                                {
                                    return false;
                                }
                            }
                        } else if dyn_only {
                            return false;
                        }
                    } else if dyn_only {
                        return false;
                    }
                    true
                };
                let mut filter = QueryFilter::default().predicate(&pred);
                if (req.flags & PQ_FLAG_INCLUDE_SENSORS) == 0 {
                    filter = filter.exclude_sensors();
                }
                if (req.flags & PQ_FLAG_STATIC_ONLY) != 0 {
                    filter.flags |= QueryFilterFlags::ONLY_FIXED;
                } else if (req.flags & PQ_FLAG_DYNAMIC_ONLY) != 0 {
                    filter.flags |= QueryFilterFlags::EXCLUDE_FIXED;
                }
                if req.groups_u32 != 0 {
                    let (m, f) = gerry_abi::unpack_collision_groups(req.groups_u32);
                    filter = filter.groups(InteractionGroups::new(
                        Group::from_bits_truncate(m as u32),
                        Group::from_bits_truncate(f as u32),
                        InteractionTestMode::And,
                    ));
                }
                if let Some(rb_h) = rb_excl {
                    filter = filter.exclude_rigid_body(rb_h);
                }

                let qp = self.broad_phase.as_query_pipeline(
                    self.narrow_phase.query_dispatcher(),
                    &self.bodies,
                    &self.colliders,
                    filter,
                );
                let solid = (req.flags & PQ_FLAG_SOLID) != 0;
                let safe_o = sanitize_vec3(req.origin, [0.0; 3]);
                let origin = Vector::new(safe_o[0], safe_o[1], safe_o[2]);
                let max_toi = if req.max_toi.is_finite() && req.max_toi > 0.0 {
                    req.max_toi
                } else {
                    1.0e6
                };

                match req.kind {
                    PHYSICS_QUERY_RAY_CLOSEST | PHYSICS_QUERY_RAY_ANY => {
                        let d = sanitize_vec3(req.dir, [0.0, 0.0, -1.0]);
                        let dv = Vector::new(d[0], d[1], d[2]);
                        let dlen_sq = dv.length_squared();
                        if dlen_sq <= 1.0e-12 {
                            continue;
                        }
                        let dir_norm = dv / dlen_sq.sqrt();
                        let ray = Ray::new(origin, dir_norm);
                        if req.kind == PHYSICS_QUERY_RAY_CLOSEST {
                            if let Some((col_h, hit)) =
                                qp.cast_ray_and_get_normal(&ray, max_toi, solid)
                            {
                                let pt = ray.point_at(hit.time_of_impact);
                                let started_inside = hit.time_of_impact <= 0.0
                                    && hit.normal.length_squared() < 1.0e-6;
                                let nrm = [hit.normal.x, hit.normal.y, hit.normal.z];
                                if hit_written < PHYSICS_QUERY_HIT_CAP {
                                    let mut out_hit = self.resolve_hit_3d(
                                        col_h,
                                        hit.time_of_impact,
                                        [pt.x, pt.y, pt.z],
                                        nrm,
                                        started_inside,
                                        req_idx as u32,
                                        entities,
                                    );
                                    out_hit.triangle_idx = match hit.feature {
                                        rapier3d::parry::shape::FeatureId::Face(id) => id,
                                        _ => u32::MAX,
                                    };
                                    buf.hits[hit_written] = out_hit;
                                    hit_written += 1;
                                } else {
                                    dropped = dropped.saturating_add(1);
                                }
                            }
                        } else if let Some((col_h, toi)) = qp.cast_ray(&ray, max_toi, solid) {
                            let pt = ray.point_at(toi);
                            if hit_written < PHYSICS_QUERY_HIT_CAP {
                                buf.hits[hit_written] = self.resolve_hit_3d(
                                    col_h,
                                    toi,
                                    [pt.x, pt.y, pt.z],
                                    [0.0; 3],
                                    toi <= 0.0,
                                    req_idx as u32,
                                    entities,
                                );
                                hit_written += 1;
                            } else {
                                dropped = dropped.saturating_add(1);
                            }
                        }
                    }

                    PHYSICS_QUERY_SPHERE_CAST
                    | PHYSICS_QUERY_CAPSULE_CAST
                    | PHYSICS_QUERY_BOX_CAST => {
                        let d = sanitize_vec3(req.dir, [0.0, -1.0, 0.0]);
                        let dv = Vector::new(d[0], d[1], d[2]);
                        let dlen_sq = dv.length_squared();
                        if dlen_sq <= 1.0e-12 {
                            continue;
                        }
                        let dir_norm = dv / dlen_sq.sqrt();
                        let dq = req.decoded_quat();
                        let pose = Pose::from_parts(
                            origin,
                            Rotation::from_xyzw(dq[0], dq[1], dq[2], dq[3]),
                        );
                        let opts = rapier3d::parry::query::ShapeCastOptions {
                            max_time_of_impact: max_toi,
                            target_distance: 0.0,
                            stop_at_penetration: true,
                            compute_impact_geometry_on_penetration: true,
                        };
                        let cast_res = match req.kind {
                            PHYSICS_QUERY_SPHERE_CAST => {
                                let r = req.shape_extents[0].max(1.0e-4);
                                let ball = Ball::new(r);
                                qp.cast_shape(&pose, dir_norm, &ball, opts)
                            }
                            PHYSICS_QUERY_CAPSULE_CAST => {
                                let r = req.shape_extents[0].max(1.0e-4);
                                let hh = req.shape_extents[1].max(1.0e-4);
                                let cap = Capsule::new_y(hh, r);
                                qp.cast_shape(&pose, dir_norm, &cap, opts)
                            }
                            PHYSICS_QUERY_BOX_CAST => {
                                qp.cast_shape(&pose, dir_norm, self.box_cast_scratch.as_ref(), opts)
                            }
                            _ => None,
                        };
                        if let Some((col_h, hit)) = cast_res {
                            let started_inside = matches!(
                                hit.status,
                                rapier3d::parry::query::ShapeCastStatus::PenetratingOrWithinTargetDist
                            ) || hit.time_of_impact <= 0.0;
                            if hit_written < PHYSICS_QUERY_HIT_CAP {
                                buf.hits[hit_written] = self.resolve_hit_3d(
                                    col_h,
                                    hit.time_of_impact,
                                    [hit.witness1.x, hit.witness1.y, hit.witness1.z],
                                    [hit.normal1.x, hit.normal1.y, hit.normal1.z],
                                    started_inside,
                                    req_idx as u32,
                                    entities,
                                );
                                hit_written += 1;
                            } else {
                                dropped = dropped.saturating_add(1);
                            }
                        }
                    }

                    PHYSICS_QUERY_SPHERE_OVERLAP => {
                        let radius = if req.shape_extents[0] > 0.0 {
                            req.shape_extents[0]
                        } else if req.max_toi > 0.0 {
                            req.max_toi
                        } else {
                            0.5
                        };
                        let req_max = if req.max_hits == 0 {
                            PHYSICS_QUERY_HIT_CAP
                        } else {
                            (req.max_hits as usize).min(PHYSICS_QUERY_HIT_CAP)
                        };
                        let pose = Pose::from_translation(origin);
                        let ball = Ball::new(radius.max(1.0e-4));
                        let mark = arena.mark();
                        if let Some(scratch) = arena.alloc_uninit_slice::<PhysicsQueryHit>(req_max)
                        {
                            let mut local_count = 0usize;
                            for (col_h, col) in qp.intersect_shape(pose, &ball) {
                                if local_count >= req_max {
                                    dropped = dropped.saturating_add(1);
                                    continue;
                                }
                                let t = col.translation();
                                let diff = t - origin;
                                let dist = diff.length();
                                let nrm = if dist > 1.0e-5 {
                                    let inv = 1.0 / dist;
                                    [diff.x * inv, diff.y * inv, diff.z * inv]
                                } else {
                                    [0.0, 1.0, 0.0]
                                };
                                let hit = self.resolve_hit_3d(
                                    col_h,
                                    dist,
                                    [t.x, t.y, t.z],
                                    nrm,
                                    true,
                                    req_idx as u32,
                                    entities,
                                );
                                scratch[local_count].write(hit);
                                local_count += 1;
                            }
                            let init_slice = unsafe {
                                core::slice::from_raw_parts_mut(
                                    scratch.as_mut_ptr() as *mut PhysicsQueryHit,
                                    local_count,
                                )
                            };
                            init_slice.sort_unstable_by(|a, b| {
                                a.toi
                                    .total_cmp(&b.toi)
                                    .then_with(|| a.entity_handle.cmp(&b.entity_handle))
                                    .then_with(|| a.static_shape_idx.cmp(&b.static_shape_idx))
                            });
                            for h in init_slice.iter() {
                                if hit_written < PHYSICS_QUERY_HIT_CAP {
                                    buf.hits[hit_written] = *h;
                                    hit_written += 1;
                                } else {
                                    dropped = dropped.saturating_add(1);
                                }
                            }
                        }
                        arena.rewind(mark);
                    }

                    PHYSICS_QUERY_POINT_PROJECT => {
                        let max_dist = if req.max_toi.is_finite() && req.max_toi > 0.0 {
                            req.max_toi
                        } else {
                            1.0e6
                        };
                        let mut best: Option<(ColliderHandle, [f32; 3], bool, f32)> = None;
                        let radii = [
                            max_dist.min(16.0),
                            max_dist.min(128.0),
                            max_dist.min(1024.0),
                            max_dist,
                        ];
                        for (ri, &r) in radii.iter().enumerate() {
                            if ri > 0 && r <= radii[ri - 1] {
                                continue;
                            }
                            let aabb = rapier3d::parry::bounding_volume::Aabb::from_half_extents(
                                origin,
                                Vector::splat(r),
                            );
                            for (col_h, col) in qp.intersect_aabb_conservative(aabb) {
                                let cpos = col.position();
                                let (wp, is_inside) = match col.shape().as_typed_shape() {
                                    rapier3d::parry::shape::TypedShape::Cuboid(cub) => {
                                        let lp =
                                            cpos.rotation.inverse() * (origin - cpos.translation);
                                        let he = cub.half_extents;
                                        let inside = lp.x.abs() <= he.x
                                            && lp.y.abs() <= he.y
                                            && lp.z.abs() <= he.z;
                                        let local_proj = if !inside || solid {
                                            Vector::new(
                                                lp.x.clamp(-he.x, he.x),
                                                lp.y.clamp(-he.y, he.y),
                                                lp.z.clamp(-he.z, he.z),
                                            )
                                        } else {
                                            let dx = he.x - lp.x.abs();
                                            let dy = he.y - lp.y.abs();
                                            let dz = he.z - lp.z.abs();
                                            if dx <= dy && dx <= dz {
                                                Vector::new(
                                                    if lp.x >= 0.0 { he.x } else { -he.x },
                                                    lp.y,
                                                    lp.z,
                                                )
                                            } else if dy <= dz {
                                                Vector::new(
                                                    lp.x,
                                                    if lp.y >= 0.0 { he.y } else { -he.y },
                                                    lp.z,
                                                )
                                            } else {
                                                Vector::new(
                                                    lp.x,
                                                    lp.y,
                                                    if lp.z >= 0.0 { he.z } else { -he.z },
                                                )
                                            }
                                        };
                                        (cpos.translation + cpos.rotation * local_proj, inside)
                                    }
                                    _ => {
                                        let p = col.shape().project_point(cpos, origin, solid);
                                        (p.point, p.is_inside)
                                    }
                                };
                                let dist = (origin - wp).length();
                                if dist <= max_dist {
                                    let take = match best {
                                        None => true,
                                        Some((bh, _, _, bd)) => {
                                            dist < bd
                                                || (dist == bd
                                                    && col_h.into_raw_parts() < bh.into_raw_parts())
                                        }
                                    };
                                    if take {
                                        best = Some((col_h, [wp.x, wp.y, wp.z], is_inside, dist));
                                    }
                                }
                            }
                            if let Some((_, _, _, bd)) = best {
                                if bd <= r {
                                    break;
                                }
                            }
                        }
                        if let Some((col_h, pt, is_inside, dist)) = best {
                            let diff = [origin.x - pt[0], origin.y - pt[1], origin.z - pt[2]];
                            let nrm = if dist > 1.0e-5 {
                                let inv = 1.0 / dist;
                                [diff[0] * inv, diff[1] * inv, diff[2] * inv]
                            } else {
                                [0.0, 1.0, 0.0]
                            };
                            if hit_written < PHYSICS_QUERY_HIT_CAP {
                                buf.hits[hit_written] = self.resolve_hit_3d(
                                    col_h,
                                    dist,
                                    pt,
                                    nrm,
                                    is_inside,
                                    req_idx as u32,
                                    entities,
                                );
                                hit_written += 1;
                            } else {
                                dropped = dropped.saturating_add(1);
                            }
                        }
                    }

                    _ => {}
                }
            }

            buf.header.hit_count = hit_written as u32;
            buf.header.dropped_hits = dropped;
            hit_written as u32
        }

        fn raycast_single(
            &mut self,
            origin: [f32; 3],
            dir: [f32; 3],
            max_toi: f32,
            flags: u32,
            groups_u32: u32,
            exclude_entity: u32,
            entities: Option<&EntityRegistry>,
            hierarchy: Option<&TransformHierarchy>,
        ) -> Option<PhysicsQueryHit> {
            self.sync_broad_phase_if_dirty();
            let d = sanitize_vec3(dir, [0.0, 0.0, -1.0]);
            let dv = Vector::new(d[0], d[1], d[2]);
            let dlen_sq = dv.length_squared();
            if dlen_sq <= 1.0e-12 {
                return None;
            }
            let dir_norm = dv / dlen_sq.sqrt();
            let o = sanitize_vec3(origin, [0.0; 3]);
            let ray = Ray::new(Vector::new(o[0], o[1], o[2]), dir_norm);
            let toi_limit = if max_toi.is_finite() && max_toi > 0.0 {
                max_toi
            } else {
                1.0e6
            };

            let req_flags = flags as u8;
            let dyn_only = (req_flags & PQ_FLAG_DYNAMIC_ONLY) != 0;
            let (rb_excl, exclude_idx) = self.exclude_rb_for_entity_3d(exclude_entity, entities);
            let pred = |_: ColliderHandle, co: &Collider| -> bool {
                if !co.is_enabled() {
                    return false;
                }
                if let Some(p) = co.parent() {
                    if let Some(rb) = self.bodies.get(p) {
                        if dyn_only
                            && (rb.is_fixed()
                                || (rb.is_kinematic()
                                    && co.collision_groups().filter == Group::NONE))
                        {
                            return false;
                        }
                        if exclude_idx != u32::MAX && !rb.is_fixed() {
                            let e_idx = rb.user_data as u32;
                            if e_idx == exclude_idx
                                || hierarchy.is_some_and(|h| h.is_descendant_of(e_idx, exclude_idx))
                            {
                                return false;
                            }
                        }
                    } else if dyn_only {
                        return false;
                    }
                } else if dyn_only {
                    return false;
                }
                true
            };
            let mut filter = QueryFilter::default().predicate(&pred);
            if (req_flags & PQ_FLAG_INCLUDE_SENSORS) == 0 {
                filter = filter.exclude_sensors();
            }
            if (req_flags & PQ_FLAG_STATIC_ONLY) != 0 {
                filter.flags |= QueryFilterFlags::ONLY_FIXED;
            } else if (req_flags & PQ_FLAG_DYNAMIC_ONLY) != 0 {
                filter.flags |= QueryFilterFlags::EXCLUDE_FIXED;
            }
            if groups_u32 != 0 {
                let (m, f) = gerry_abi::unpack_collision_groups(groups_u32);
                filter = filter.groups(InteractionGroups::new(
                    Group::from_bits_truncate(m as u32),
                    Group::from_bits_truncate(f as u32),
                    InteractionTestMode::And,
                ));
            }
            if let Some(rb_h) = rb_excl {
                filter = filter.exclude_rigid_body(rb_h);
            }

            let qp = self.broad_phase.as_query_pipeline(
                self.narrow_phase.query_dispatcher(),
                &self.bodies,
                &self.colliders,
                filter,
            );
            let solid = (req_flags & PQ_FLAG_SOLID) != 0;
            qp.cast_ray_and_get_normal(&ray, toi_limit, solid)
                .map(|(col_h, hit)| {
                    let pt = ray.point_at(hit.time_of_impact);
                    let started_inside =
                        hit.time_of_impact <= 0.0 && hit.normal.length_squared() < 1.0e-6;
                    let mut out_hit = self.resolve_hit_3d(
                        col_h,
                        hit.time_of_impact,
                        [pt.x, pt.y, pt.z],
                        [hit.normal.x, hit.normal.y, hit.normal.z],
                        started_inside,
                        0,
                        entities,
                    );
                    out_hit.triangle_idx = match hit.feature {
                        rapier3d::parry::shape::FeatureId::Face(id) => id,
                        _ => u32::MAX,
                    };
                    out_hit
                })
        }

        fn set_body_config(&mut self, pool_slot: u32, aux16: u16, raw_words: [u32; 6]) -> bool {
            let Some(&(rb_h, col_h)) = self.pool_handles.get(pool_slot as usize) else {
                return false;
            };
            let wake = (aux16 & BODY_CONFIG_FLAG_WAKE) != 0;
            let update_flags = (aux16 & (0x00FF | BODY_CONFIG_FLAG_DYNAMIC)) != 0;

            if update_flags {
                let is_sensor = (aux16 & BODY_CONFIG_FLAG_SENSOR) != 0;
                if let Some(col) = self.colliders.get_mut(col_h) {
                    col.set_sensor(is_sensor);
                    if is_sensor {
                        let ev = col.active_events() | ActiveEvents::COLLISION_EVENTS;
                        col.set_active_events(ev);
                    }
                }
            }
            if (aux16 & BODY_CONFIG_FLAG_APPLY_GROUPS) != 0 {
                let new_groups = groups_from_u32_3d(raw_words[3]);
                if let Some(col) = self.colliders.get_mut(col_h) {
                    if col.collision_groups() != new_groups {
                        col.set_collision_groups(new_groups);
                    }
                }
            }

            if let Some(rb) = self.bodies.get_mut(rb_h) {
                if update_flags {
                    if (aux16 & BODY_CONFIG_FLAG_KINEMATIC_POS) != 0 {
                        rb.set_body_type(RigidBodyType::KinematicPositionBased, wake);
                    } else if (aux16 & BODY_CONFIG_FLAG_KINEMATIC_VEL) != 0 {
                        rb.set_body_type(RigidBodyType::KinematicVelocityBased, wake);
                    } else if (aux16 & BODY_CONFIG_FLAG_DYNAMIC) != 0 {
                        rb.set_body_type(RigidBodyType::Dynamic, wake);
                    }
                    rb.enable_ccd((aux16 & BODY_CONFIG_FLAG_CCD) != 0);
                    rb.set_locked_axes(locked_axes_from_bits_3d(aux16), wake);
                }
                if (aux16 & BODY_CONFIG_FLAG_APPLY_DAMPING) != 0 {
                    let ld = f32::from_bits(raw_words[0]);
                    let ad = f32::from_bits(raw_words[1]);
                    if ld.is_finite() {
                        rb.set_linear_damping(ld.max(0.0));
                    }
                    if ad.is_finite() {
                        rb.set_angular_damping(ad.max(0.0));
                    }
                }
                if (aux16 & BODY_CONFIG_FLAG_APPLY_GRAVITY_SCALE) != 0 {
                    let gs = f32::from_bits(raw_words[2]);
                    if gs.is_finite() {
                        rb.set_gravity_scale(gs, wake);
                    }
                }
                if wake {
                    rb.wake_up(true);
                }
            }
            self.bp_dirty = true;
            self.bp_struct_dirty = true;
            true
        }

        fn char_create(
            &mut self,
            pool_slot: u32,
            shape_id: u16,
            autostep_max_h: f32,
            autostep_min_w: f32,
            max_slope_rad: f32,
            snap_dist: f32,
            offset_m: f32,
            flags: u32,
        ) -> bool {
            let slot_idx = pool_slot as usize;
            if slot_idx >= self.pool_handles.len() || slot_idx >= self.body_to_char.len() {
                return false;
            }
            let Some(shape_entry) = self.dynamic_shapes.get(shape_id as usize) else {
                return false;
            };
            let existing = self.body_to_char[slot_idx] as usize;
            let char_idx = if existing < CHAR_POOL_CAP {
                existing
            } else if let Some(idx) = self.chars.iter().position(|c| !c.active) {
                idx
            } else {
                return false;
            };

            let offset = if offset_m.is_finite() && offset_m > 1.0e-4 {
                offset_m
            } else {
                0.02
            };
            let autostep = if autostep_max_h.is_finite() && autostep_max_h > 0.0 {
                let min_w = if autostep_min_w.is_finite() && autostep_min_w > 0.0 {
                    autostep_min_w
                } else {
                    0.25
                };
                Some(rapier3d::control::CharacterAutostep {
                    max_height: rapier3d::control::CharacterLength::Absolute(autostep_max_h),
                    min_width: rapier3d::control::CharacterLength::Absolute(min_w),
                    include_dynamic_bodies: (flags & (1 << 1)) == 0,
                })
            } else {
                None
            };
            let snap_to_ground = if snap_dist.is_finite() && snap_dist > 0.0 {
                Some(rapier3d::control::CharacterLength::Absolute(snap_dist))
            } else {
                None
            };
            let max_slope = if max_slope_rad.is_finite() && max_slope_rad > 0.0 {
                max_slope_rad
            } else {
                core::f32::consts::FRAC_PI_4
            };
            let controller = rapier3d::control::KinematicCharacterController {
                up: Vector::Y,
                offset: rapier3d::control::CharacterLength::Absolute(offset),
                slide: (flags & (1 << 2)) == 0,
                autostep,
                max_slope_climb_angle: max_slope,
                min_slope_slide_angle: max_slope,
                snap_to_ground,
                normal_nudge_factor: 1.0e-4,
            };

            self.chars[char_idx] = PooledChar3D {
                active: true,
                shape: shape_entry.shape.clone(),
                controller,
                last_translation: [0.0; 3],
                grounded: false,
                sliding_down_slope: false,
            };
            self.body_to_char[slot_idx] = char_idx as u8;
            true
        }

        fn char_move(&mut self, pool_slot: u32, delta: [f32; 3], dt: f32) -> bool {
            let slot_idx = pool_slot as usize;
            let Some(&char_idx_u8) = self.body_to_char.get(slot_idx) else {
                return false;
            };
            let char_idx = char_idx_u8 as usize;
            if char_idx >= CHAR_POOL_CAP || !self.chars[char_idx].active {
                return false;
            }
            if self.bp_struct_dirty {
                self.sync_broad_phase_zero_dt();
            }
            let &(rb_h, col_h) = &self.pool_handles[slot_idx];
            let Some(rb) = self.bodies.get(rb_h) else {
                return false;
            };
            let current_pose = *rb.position();
            let col_groups = self
                .colliders
                .get(col_h)
                .map(|c| c.collision_groups())
                .unwrap_or_default();

            let safe_d = sanitize_vec3(delta, [0.0; 3]);
            let desired = Vector::new(safe_d[0], safe_d[1], safe_d[2]);
            let eff = {
                let pred = |_: ColliderHandle, co: &Collider| co.is_enabled();
                let filter = QueryFilter::default()
                    .exclude_rigid_body(rb_h)
                    .exclude_sensors()
                    .groups(col_groups)
                    .predicate(&pred);
                let qp = self.broad_phase.as_query_pipeline(
                    self.narrow_phase.query_dispatcher(),
                    &self.bodies,
                    &self.colliders,
                    filter,
                );
                let cslot = &self.chars[char_idx];
                cslot.controller.move_shape(
                    dt.max(1.0e-6),
                    &qp,
                    &*cslot.shape,
                    &current_pose,
                    desired,
                    |_| {},
                )
            };

            let new_t = current_pose.translation + eff.translation;
            if let Some(rb_mut) = self.bodies.get_mut(rb_h) {
                rb_mut.set_translation(new_t, true);
                rb_mut.wake_up(true);
            }
            self.bp_dirty = true;
            let cslot = &mut self.chars[char_idx];
            cslot.last_translation = [eff.translation.x, eff.translation.y, eff.translation.z];
            cslot.grounded = eff.grounded;
            cslot.sliding_down_slope = eff.is_sliding_down_slope;
            true
        }

        fn char_remove(&mut self, pool_slot: u32) -> bool {
            let slot_idx = pool_slot as usize;
            let Some(&char_idx_u8) = self.body_to_char.get(slot_idx) else {
                return false;
            };
            let char_idx = char_idx_u8 as usize;
            if char_idx >= CHAR_POOL_CAP || !self.chars[char_idx].active {
                return false;
            }
            self.chars[char_idx] = PooledChar3D::default();
            self.body_to_char[slot_idx] = u8::MAX;
            true
        }

        fn char_state(&self, pool_slot: u32) -> Option<([f32; 3], [f32; 3], bool, bool)> {
            let slot_idx = pool_slot as usize;
            let &char_idx_u8 = self.body_to_char.get(slot_idx)?;
            let char_idx = char_idx_u8 as usize;
            if char_idx >= CHAR_POOL_CAP || !self.chars[char_idx].active {
                return None;
            }
            let &(rb_h, _) = self.pool_handles.get(slot_idx)?;
            let rb = self.bodies.get(rb_h)?;
            let t = rb.translation();
            let cslot = &self.chars[char_idx];
            Some((
                [t.x, t.y, t.z],
                cslot.last_translation,
                cslot.grounded,
                cslot.sliding_down_slope,
            ))
        }

        fn joint_create(
            &mut self,
            joint_slot: u16,
            slot_a: u32,
            slot_b: Option<u32>,
            kind: u8,
            payload: JointPayload,
        ) -> bool {
            let j_idx = joint_slot as usize;
            if j_idx >= JOINT_POOL_CAP {
                return false;
            }
            let Some(&(rb_a, _)) = self.pool_handles.get(slot_a as usize) else {
                return false;
            };
            let rb_b = match slot_b {
                Some(sb) => {
                    let Some(&(h, _)) = self.pool_handles.get(sb as usize) else {
                        return false;
                    };
                    h
                }
                None => self.ensure_fixed_root_3d(),
            };
            if rb_a == rb_b {
                return false;
            }
            if let Some(old_h) = self.joint_slots[j_idx].handle.take() {
                self.impulse_joints.remove(old_h, false);
                self.active_joint_count = self.active_joint_count.saturating_sub(1);
            }

            let raw_a = sanitize_vec3(payload.anchor_a, [0.0; 3]);
            let anc_in = Vector::new(raw_a[0], raw_a[1], raw_a[2]);
            let world_anchor = (payload.joint_flags & JOINT_FLAG_WORLD_ANCHOR) != 0;
            let contacts = (payload.joint_flags & JOINT_FLAG_CONTACTS_ENABLED) != 0;
            let wake = (payload.joint_flags & JOINT_FLAG_WAKE_BODIES) != 0;

            let pos_a = *self.bodies[rb_a].position();
            let pos_b = *self.bodies[rb_b].position();
            let (local_a1, local_a2) = if world_anchor {
                let la1 = pos_a.rotation.inverse() * (anc_in - pos_a.translation);
                let la2 = pos_b.rotation.inverse() * (anc_in - pos_b.translation);
                (la1, la2)
            } else {
                let world_p = pos_a.translation + pos_a.rotation * anc_in;
                let la2 = pos_b.rotation.inverse() * (world_p - pos_b.translation);
                (anc_in, la2)
            };

            let ax_raw = Vector::new(
                (payload.axis_snorm16[0] as f32) / 32767.0,
                (payload.axis_snorm16[1] as f32) / 32767.0,
                (payload.axis_snorm16[2] as f32) / 32767.0,
            );
            let ax_len_sq = ax_raw.length_squared();
            let axis_in = if ax_len_sq > 1.0e-6 {
                ax_raw / ax_len_sq.sqrt()
            } else {
                Vector::Y
            };
            let local_axis = if world_anchor {
                (pos_a.rotation.inverse() * axis_in).normalize_or(Vector::Y)
            } else {
                axis_in
            };

            let generic: GenericJoint = match kind {
                JOINT_KIND_FIXED => FixedJointBuilder::new()
                    .local_anchor1(local_a1)
                    .local_anchor2(local_a2)
                    .contacts_enabled(contacts)
                    .build()
                    .into(),
                JOINT_KIND_REVOLUTE => RevoluteJointBuilder::new(local_axis)
                    .local_anchor1(local_a1)
                    .local_anchor2(local_a2)
                    .contacts_enabled(contacts)
                    .build()
                    .into(),
                JOINT_KIND_SPHERICAL => SphericalJointBuilder::new()
                    .local_anchor1(local_a1)
                    .local_anchor2(local_a2)
                    .contacts_enabled(contacts)
                    .build()
                    .into(),
                JOINT_KIND_PRISMATIC => PrismaticJointBuilder::new(local_axis)
                    .local_anchor1(local_a1)
                    .local_anchor2(local_a2)
                    .contacts_enabled(contacts)
                    .build()
                    .into(),
                JOINT_KIND_SPRING => {
                    let wp1 = pos_a.translation + pos_a.rotation * local_a1;
                    let wp2 = pos_b.translation + pos_b.rotation * local_a2;
                    let rest = wp1.distance(wp2);
                    SpringJointBuilder::new(rest, 100.0, 5.0)
                        .local_anchor1(local_a1)
                        .local_anchor2(local_a2)
                        .contacts_enabled(contacts)
                        .build()
                        .into()
                }
                _ => return false,
            };

            let jh = self.impulse_joints.insert(rb_a, rb_b, generic, wake);
            self.joint_slots[j_idx] = PooledJointSlot3D {
                handle: Some(jh),
                slot_a,
                slot_b,
                kind,
            };
            self.active_joint_count = self.active_joint_count.saturating_add(1);
            true
        }

        fn joint_set_motor(&mut self, joint_slot: u16, flags: u8, raw_words: [u32; 6]) -> bool {
            let j_idx = joint_slot as usize;
            let Some(slot) = self.joint_slots.get(j_idx).copied() else {
                return false;
            };
            let Some(jh) = slot.handle else {
                return false;
            };
            let Some(joint) = self.impulse_joints.get_mut(jh, true) else {
                return false;
            };
            let axis = match slot.kind {
                JOINT_KIND_PRISMATIC | JOINT_KIND_SPRING => JointAxis::LinX,
                _ => JointAxis::AngX,
            };

            if flags == 0 {
                let target_pos = f32::from_bits(raw_words[0]);
                let target_vel = f32::from_bits(raw_words[1]);
                let stiffness = f32::from_bits(raw_words[2]);
                let damping = f32::from_bits(raw_words[3]);
                let max_force = f32::from_bits(raw_words[4]);
                let motor_flags = raw_words[5];
                let model = if (motor_flags & 1) != 0 {
                    MotorModel::ForceBased
                } else {
                    MotorModel::AccelerationBased
                };
                joint.data.set_motor_model(axis, model);
                joint.data.set_motor(
                    axis,
                    if target_pos.is_finite() {
                        target_pos
                    } else {
                        0.0
                    },
                    if target_vel.is_finite() {
                        target_vel
                    } else {
                        0.0
                    },
                    if stiffness.is_finite() {
                        stiffness.max(0.0)
                    } else {
                        0.0
                    },
                    if damping.is_finite() {
                        damping.max(0.0)
                    } else {
                        0.0
                    },
                );
                if max_force.is_finite() && max_force > 0.0 {
                    joint.data.set_motor_max_force(axis, max_force);
                }
                true
            } else if flags == 1 {
                let min_v = f32::from_bits(raw_words[0]);
                let max_v = f32::from_bits(raw_words[1]);
                let bx = f32::from_bits(raw_words[2]);
                let by = f32::from_bits(raw_words[3]);
                let bz = f32::from_bits(raw_words[4]);
                let sub_flags = raw_words[5];
                let apply_limits = if sub_flags == 0 {
                    min_v.is_finite()
                        && max_v.is_finite()
                        && min_v <= max_v
                        && (min_v != 0.0 || max_v != 0.0)
                } else {
                    (sub_flags & 1) != 0 && min_v.is_finite() && max_v.is_finite() && min_v <= max_v
                };
                if apply_limits {
                    joint.data.set_limits(axis, [min_v, max_v]);
                }
                let apply_anchor = if sub_flags == 0 {
                    bx != 0.0 || by != 0.0 || bz != 0.0
                } else {
                    (sub_flags & 2) != 0
                };
                if apply_anchor {
                    let s = sanitize_vec3([bx, by, bz], [0.0; 3]);
                    joint.data.set_local_anchor2(Vector::new(s[0], s[1], s[2]));
                }
                true
            } else {
                false
            }
        }

        fn joint_remove(&mut self, joint_slot: u16) -> bool {
            let j_idx = joint_slot as usize;
            let Some(slot) = self.joint_slots.get_mut(j_idx) else {
                return false;
            };
            let Some(jh) = slot.handle.take() else {
                return false;
            };
            self.impulse_joints.remove(jh, true);
            self.active_joint_count = self.active_joint_count.saturating_sub(1);
            *slot = PooledJointSlot3D::default();
            true
        }

        fn step_capsule_character(
            &mut self,
            center_pos: [f32; 3],
            desired_translation: [f32; 3],
            radius: f32,
            half_height: f32,
            autostep_max_h: f32,
            autostep_min_w: f32,
            snap_to_ground_m: f32,
            dt: f32,
        ) -> ([f32; 3], bool, bool) {
            self.sync_broad_phase_if_dirty();
            let pred = |_: ColliderHandle, co: &Collider| co.is_enabled();
            let mut filter = QueryFilter::default().exclude_sensors().predicate(&pred);
            filter.flags |= QueryFilterFlags::ONLY_FIXED;
            let qp = self.broad_phase.as_query_pipeline(
                self.narrow_phase.query_dispatcher(),
                &self.bodies,
                &self.colliders,
                filter,
            );
            let controller = rapier3d::control::KinematicCharacterController {
                up: Vector::Y,
                offset: rapier3d::control::CharacterLength::Absolute(0.02),
                slide: true,
                autostep: if autostep_max_h > 0.0 {
                    Some(rapier3d::control::CharacterAutostep {
                        max_height: rapier3d::control::CharacterLength::Absolute(autostep_max_h),
                        min_width: rapier3d::control::CharacterLength::Absolute(autostep_min_w),
                        include_dynamic_bodies: false,
                    })
                } else {
                    None
                },
                max_slope_climb_angle: core::f32::consts::FRAC_PI_4,
                min_slope_slide_angle: core::f32::consts::FRAC_PI_4,
                snap_to_ground: if snap_to_ground_m > 0.0 {
                    Some(rapier3d::control::CharacterLength::Absolute(
                        snap_to_ground_m,
                    ))
                } else {
                    None
                },
                normal_nudge_factor: 1.0e-4,
            };
            let shape = Capsule::new_y(half_height.max(1.0e-4), radius.max(1.0e-4));
            let sc = sanitize_vec3(center_pos, [0.0; 3]);
            let sd = sanitize_vec3(desired_translation, [0.0; 3]);
            let pose = Pose::from_translation(Vector::new(sc[0], sc[1], sc[2]));
            let eff = controller.move_shape(
                dt.max(1.0e-6),
                &qp,
                &shape,
                &pose,
                Vector::new(sd[0], sd[1], sd[2]),
                |_| {},
            );
            (
                [eff.translation.x, eff.translation.y, eff.translation.z],
                eff.grounded,
                eff.is_sliding_down_slope,
            )
        }

        fn estimated_heap_bytes(&self) -> u32 {
            let bodies_b = self.bodies.len().saturating_mul(512);
            let cols_b = self.colliders.len().saturating_mul(384);
            let static_b = self.static_scene.shape_count().saturating_mul(256);
            let aux_b = self.pool_handles.capacity().saturating_mul(16)
                + self.pre_step_awake.capacity().saturating_mul(8)
                + self.just_slept.capacity().saturating_mul(4)
                + self.body_to_char.capacity()
                + self.chars.capacity().saturating_mul(128)
                + self.joint_slots.capacity().saturating_mul(32);
            (bodies_b + cols_b + static_b + aux_b) as u32
        }

        fn hash_awake_bodies(&self, mix_u32: &mut dyn FnMut(u32)) {
            #[inline]
            fn f_bits(v: f32) -> u32 {
                if v == 0.0 {
                    0
                } else {
                    v.to_bits()
                }
            }
            #[inline]
            fn avalanche64(mut x: u64) -> u64 {
                x = x.wrapping_add(0x9E37_79B9_7F4A_7C15);
                x = (x ^ (x >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
                x = (x ^ (x >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
                x ^ (x >> 31)
            }
            #[inline]
            fn accum_body(
                sum1: &mut u64,
                sum2: &mut u64,
                xor_acc: &mut u64,
                count: &mut u32,
                eid: u32,
                words: [u32; 13],
            ) {
                let mut d = 0xCBF2_9CE4_8422_2325u64 ^ (eid as u64);
                d = d.wrapping_mul(0x0100_0000_01B3);
                for w in words {
                    d ^= w as u64;
                    d = d.wrapping_mul(0x0100_0000_01B3);
                }
                let h1 = avalanche64(d);
                let h2 = avalanche64(d ^ 0x517C_C1B7_2722_0A95);
                *sum1 = sum1.wrapping_add(h1);
                *sum2 = sum2.wrapping_add(h2);
                *xor_acc ^= h1 ^ h2.rotate_left(17);
                *count = count.wrapping_add(1);
            }
            let mut sum1 = 0u64;
            let mut sum2 = 0u64;
            let mut xor_acc = 0u64;
            let mut count = 0u32;
            if self.has_stepped {
                for handle in self.islands.active_bodies() {
                    if let Some(rb) = self.bodies.get(handle) {
                        if !rb.is_enabled() || rb.is_fixed() {
                            continue;
                        }
                        let eid = rb.user_data as u32;
                        if eid == GAME_NONE_ENTITY {
                            continue;
                        }
                        let t = rb.translation();
                        let r = rb.rotation().to_array();
                        let lv = rb.linvel();
                        let av = rb.angvel();
                        accum_body(
                            &mut sum1,
                            &mut sum2,
                            &mut xor_acc,
                            &mut count,
                            eid,
                            [
                                f_bits(t.x),
                                f_bits(t.y),
                                f_bits(t.z),
                                f_bits(r[0]),
                                f_bits(r[1]),
                                f_bits(r[2]),
                                f_bits(r[3]),
                                f_bits(lv.x),
                                f_bits(lv.y),
                                f_bits(lv.z),
                                f_bits(av.x),
                                f_bits(av.y),
                                f_bits(av.z),
                            ],
                        );
                    }
                }
            } else {
                for (_, rb) in self.bodies.iter() {
                    if !rb.is_enabled() || rb.is_fixed() || rb.is_sleeping() {
                        continue;
                    }
                    let eid = rb.user_data as u32;
                    if eid == GAME_NONE_ENTITY {
                        continue;
                    }
                    let t = rb.translation();
                    let r = rb.rotation().to_array();
                    let lv = rb.linvel();
                    let av = rb.angvel();
                    accum_body(
                        &mut sum1,
                        &mut sum2,
                        &mut xor_acc,
                        &mut count,
                        eid,
                        [
                            f_bits(t.x),
                            f_bits(t.y),
                            f_bits(t.z),
                            f_bits(r[0]),
                            f_bits(r[1]),
                            f_bits(r[2]),
                            f_bits(r[3]),
                            f_bits(lv.x),
                            f_bits(lv.y),
                            f_bits(lv.z),
                            f_bits(av.x),
                            f_bits(av.y),
                            f_bits(av.z),
                        ],
                    );
                }
            }
            mix_u32(count);
            mix_u32(sum1 as u32);
            mix_u32((sum1 >> 32) as u32);
            mix_u32(sum2 as u32);
            mix_u32((sum2 >> 32) as u32);
            mix_u32(xor_acc as u32);
            mix_u32((xor_acc >> 32) as u32);
        }
    }
}

// ============================================================================
// 2D Feature Backend: `rapier2d 0.36.1` + `parry2d 0.31.1` (`--features dim2`)
// ============================================================================
#[cfg(all(feature = "dim2", not(feature = "dim3")))]
pub mod backend_2d {
    use super::*;
    use rapier2d::geometry::ContactPair;
    use rapier2d::pipeline::EventHandler;
    use rapier2d::prelude::*;

    struct ZeroAllocEventHandler2D {
        queue: CollisionEventQueue,
    }

    impl ZeroAllocEventHandler2D {
        fn new(cap: usize) -> Self {
            Self {
                queue: CollisionEventQueue::new(cap),
            }
        }
    }

    impl EventHandler for ZeroAllocEventHandler2D {
        fn handle_collision_event(
            &self,
            bodies: &RigidBodySet,
            colliders: &ColliderSet,
            event: CollisionEvent,
            contact_pair: Option<&ContactPair>,
        ) {
            let (started, h1, h2, flags) = match event {
                CollisionEvent::Started(a, b, f) => (true, a, b, f),
                CollisionEvent::Stopped(a, b, f) => (false, a, b, f),
            };
            let entity_of = |h: ColliderHandle| -> u32 {
                colliders
                    .get(h)
                    .and_then(|c| c.parent())
                    .and_then(|p| bodies.get(p))
                    .map(|rb| {
                        if rb.is_fixed() {
                            GAME_NONE_ENTITY
                        } else {
                            rb.user_data as u32
                        }
                    })
                    .unwrap_or(GAME_NONE_ENTITY)
            };
            let entity_a = entity_of(h1);
            let entity_b = entity_of(h2);
            if entity_a == GAME_NONE_ENTITY && entity_b == GAME_NONE_ENTITY {
                return;
            }

            let mut contact_pos = [0.0f32; 3];
            let mut impulse_mag = 0.0f32;
            if let Some(cp) = contact_pair {
                impulse_mag = cp.total_impulse_magnitude();
                if let Some((_, contact)) = cp.find_deepest_contact() {
                    if let Some(c1) = colliders.get(cp.collider1) {
                        let wp = *c1.position() * contact.local_p1;
                        contact_pos = [wp.x, wp.y, 0.0];
                    }
                }
            } else if let (Some(c1), Some(c2)) = (colliders.get(h1), colliders.get(h2)) {
                let p1 = c1.translation();
                let p2 = c2.translation();
                contact_pos = [0.5 * (p1.x + p2.x), 0.5 * (p1.y + p2.y), 0.0];
            }

            self.queue.push(PhysicsCollisionEvent {
                started,
                is_sensor: flags.contains(CollisionEventFlags::SENSOR),
                entity_a,
                entity_b,
                contact_pos,
                impulse_mag,
            });
        }

        fn handle_contact_force_event(
            &self,
            _dt: Real,
            _bodies: &RigidBodySet,
            _colliders: &ColliderSet,
            _contact_pair: &ContactPair,
            _total_force_magnitude: Real,
        ) {
        }

        fn handle_soft_body_tear_event(
            &self,
            _soft_bodies: &SoftBodySet,
            _event: &SoftBodyTearEvent,
        ) {
        }
    }

    #[derive(Clone)]
    struct PooledShape2D {
        shape: SharedShape,
        density: f32,
        friction: f32,
        restitution: f32,
        flags: u8,
        phys_material: u8,
        collision_groups_u32: u32,
    }

    fn build_dynamic_shape_2d(spec: &DynamicShapeSpec) -> PooledShape2D {
        let hx = spec.half_extents[0].max(0.02);
        let hy = spec.half_extents[1].max(0.02);
        let shape = match spec.kind {
            DYNAMIC_SHAPE_SPHERE => SharedShape::ball(hx),
            DYNAMIC_SHAPE_BOX | DYNAMIC_SHAPE_CYLINDER => SharedShape::cuboid(hx, hy),
            DYNAMIC_SHAPE_CAPSULE => SharedShape::capsule_y(hy, hx),
            _ => SharedShape::ball(hx),
        };
        PooledShape2D {
            shape,
            density: if spec.density > 0.0 {
                spec.density
            } else {
                1.0
            },
            friction: spec.friction.clamp(0.0, 2.0),
            restitution: spec.restitution.clamp(0.0, 1.0),
            flags: spec.flags,
            phys_material: spec.phys_material,
            collision_groups_u32: spec.collision_groups_u32,
        }
    }

    #[derive(Clone)]
    struct PooledChar2D {
        active: bool,
        shape: SharedShape,
        controller: rapier2d::control::KinematicCharacterController,
        last_translation: [f32; 3],
        grounded: bool,
        sliding_down_slope: bool,
    }

    impl Default for PooledChar2D {
        fn default() -> Self {
            Self {
                active: false,
                shape: SharedShape::capsule_y(0.5, 0.4),
                controller: rapier2d::control::KinematicCharacterController::default(),
                last_translation: [0.0; 3],
                grounded: false,
                sliding_down_slope: false,
            }
        }
    }

    #[derive(Copy, Clone, Default)]
    struct PooledJointSlot2D {
        handle: Option<ImpulseJointHandle>,
        slot_a: u32,
        slot_b: Option<u32>,
        kind: u8,
    }

    #[inline]
    fn groups_from_u32_2d(groups_u32: u32) -> InteractionGroups {
        if groups_u32 == 0 {
            InteractionGroups::default()
        } else {
            let (m, f) = gerry_abi::unpack_collision_groups(groups_u32);
            InteractionGroups::new(
                Group::from_bits_truncate(m as u32),
                Group::from_bits_truncate(f as u32),
                InteractionTestMode::And,
            )
        }
    }

    #[inline]
    fn locked_axes_from_bits_2d(bits: u16) -> LockedAxes {
        let mut locked = LockedAxes::empty();
        if (bits
            & (BODY_CONFIG_FLAG_LOCK_ROT_X
                | BODY_CONFIG_FLAG_LOCK_ROT_Y
                | BODY_CONFIG_FLAG_LOCK_ROT_Z))
            != 0
        {
            locked |= LockedAxes::ROTATION_LOCKED;
        }
        if (bits & BODY_CONFIG_FLAG_LOCK_TRANS_Y) != 0 {
            locked |= LockedAxes::TRANSLATION_LOCKED_Y;
        }
        locked
    }

    pub struct Rapier2DBackend {
        gravity: Vector,
        integration_parameters: IntegrationParameters,
        physics_pipeline: PhysicsPipeline,
        islands: IslandManager,
        broad_phase: BroadPhaseBvh,
        narrow_phase: NarrowPhase,
        bodies: RigidBodySet,
        colliders: ColliderSet,
        impulse_joints: ImpulseJointSet,
        multibody_joints: MultibodyJointSet,
        soft_bodies: SoftBodySet,
        ccd_solver: CCDSolver,
        collision_handler: ZeroAllocEventHandler2D,
        projectile_handles: [RigidBodyHandle; PROJECTILE_POOL_COUNT as usize],
        projectile_cursor: usize,
        pool_handles: Vec<(RigidBodyHandle, ColliderHandle)>,
        dynamic_shapes: Vec<PooledShape2D>,
        static_collider_handles: Vec<Option<ColliderHandle>>,
        wake_scratch: Vec<RigidBodyHandle>,
        fixed_root: RigidBodyHandle,
        total_dynamic: u32,
        has_stepped: bool,
        bp_dirty: bool,
        bp_struct_dirty: bool,
        chars: Vec<PooledChar2D>,
        body_to_char: Vec<u8>,
        joint_slots: Vec<PooledJointSlot2D>,
        active_joint_count: u16,
        pre_step_awake: Vec<RigidBodyHandle>,
        just_slept: Vec<u32>,
        box_cast_scratch: SharedShape,
        static_scene: StaticScene,
    }

    impl Rapier2DBackend {
        pub fn new() -> Self {
            let integration_parameters = IntegrationParameters {
                dt: 1.0 / 60.0,
                num_solver_iterations: 4,
                ..Default::default()
            };
            Self {
                gravity: Vector::new(0.0, -9.81),
                integration_parameters,
                physics_pipeline: PhysicsPipeline::new(),
                islands: IslandManager::new(),
                broad_phase: BroadPhaseBvh::new(),
                narrow_phase: NarrowPhase::new(),
                bodies: RigidBodySet::new(),
                colliders: ColliderSet::new(),
                impulse_joints: ImpulseJointSet::new(),
                multibody_joints: MultibodyJointSet::new(),
                soft_bodies: SoftBodySet::new(),
                ccd_solver: CCDSolver::new(),
                collision_handler: ZeroAllocEventHandler2D::new(GAME_EVENT_CAPACITY),
                projectile_handles: [RigidBodyHandle::invalid(); PROJECTILE_POOL_COUNT as usize],
                projectile_cursor: 0,
                pool_handles: Vec::new(),
                dynamic_shapes: Vec::new(),
                static_collider_handles: Vec::new(),
                wake_scratch: Vec::with_capacity(256),
                fixed_root: RigidBodyHandle::invalid(),
                total_dynamic: 0,
                has_stepped: false,
                bp_dirty: false,
                bp_struct_dirty: false,
                chars: vec![PooledChar2D::default(); CHAR_POOL_CAP],
                body_to_char: Vec::new(),
                joint_slots: vec![PooledJointSlot2D::default(); JOINT_POOL_CAP],
                active_joint_count: 0,
                pre_step_awake: Vec::new(),
                just_slept: Vec::new(),
                box_cast_scratch: SharedShape::cuboid(0.5, 0.5),
                static_scene: StaticScene::empty(),
            }
        }

        fn sync_broad_phase_zero_dt(&mut self) {
            let params = IntegrationParameters {
                dt: 0.0,
                ..self.integration_parameters
            };
            self.physics_pipeline.step(
                self.gravity,
                &params,
                &mut self.islands,
                &mut self.broad_phase,
                &mut self.narrow_phase,
                &mut self.bodies,
                &mut self.colliders,
                &mut self.impulse_joints,
                &mut self.multibody_joints,
                &mut self.soft_bodies,
                &mut self.ccd_solver,
                &(),
                &(),
            );
            self.bp_dirty = false;
            self.bp_struct_dirty = false;
            if self.bodies.get(self.fixed_root).is_some() {
                let _ = self.bodies.get_mut(self.fixed_root);
            }
        }

        #[inline]
        fn sync_broad_phase_if_dirty(&mut self) {
            if self.bp_dirty {
                self.sync_broad_phase_zero_dt();
            }
        }

        #[inline]
        fn ensure_fixed_root_2d(&mut self) -> RigidBodyHandle {
            if self.bodies.get(self.fixed_root).is_some() {
                self.fixed_root
            } else {
                let h = self.bodies.insert(
                    RigidBodyBuilder::fixed()
                        .user_data(u32::MAX as u128)
                        .build(),
                );
                self.fixed_root = h;
                h
            }
        }

        #[inline]
        #[allow(clippy::too_many_arguments)]
        fn resolve_hit_2d(
            &self,
            col_h: ColliderHandle,
            toi: f32,
            point: [f32; 3],
            normal: [f32; 3],
            started_inside: bool,
            req_index: u32,
            entities: Option<&EntityRegistry>,
        ) -> PhysicsQueryHit {
            let Some(col) = self.colliders.get(col_h) else {
                return PhysicsQueryHit::zeroed();
            };
            let mut flags = PQ_HIT_VALID;
            if col.is_sensor() {
                flags |= PQ_HIT_SENSOR;
            }
            if started_inside {
                flags |= PQ_HIT_STARTED_INSIDE;
            }
            let cg = col.collision_groups();
            let collider_groups = gerry_abi::pack_collision_groups(
                cg.memberships.bits() as u16,
                cg.filter.bits() as u16,
            );
            let (entity_handle, static_shape_idx, material_id, user_flags) =
                if let Some(rb) = col.parent().and_then(|p| self.bodies.get(p)) {
                    if rb.is_fixed() {
                        flags |= PQ_HIT_STATIC;
                        let s_idx = col.user_data as u32;
                        let shape_ref = self.static_scene.shapes().get(s_idx as usize);
                        let mat_id = shape_ref.map_or(0, |s| s.material_id as u32);
                        let uflags = shape_ref.map_or(0, |s| s.flags as u32);
                        (GAME_NONE_ENTITY, s_idx, mat_id, uflags)
                    } else {
                        flags |= PQ_HIT_DYNAMIC;
                        let e_idx = rb.user_data as u32;
                        let handle = entities.map_or(e_idx, |reg| reg.handle_at(e_idx));
                        (handle, u32::MAX, col.user_data as u32, 0)
                    }
                } else {
                    flags |= PQ_HIT_STATIC;
                    (GAME_NONE_ENTITY, col.user_data as u32, 0, 0)
                };
            PhysicsQueryHit {
                entity_handle,
                static_shape_idx,
                toi,
                flags,
                point,
                material_id,
                normal,
                req_index,
                triangle_idx: u32::MAX,
                collider_groups,
                user_flags,
                _reserved: 0,
            }
        }

        #[inline]
        fn exclude_rb_for_entity_2d(
            &self,
            exclude_entity: u32,
            entities: Option<&EntityRegistry>,
        ) -> (Option<RigidBodyHandle>, u32) {
            if exclude_entity == GAME_NONE_ENTITY {
                return (None, u32::MAX);
            }
            if let Some(reg) = entities {
                let Some(idx) = reg.index_of_live(exclude_entity) else {
                    return (None, u32::MAX);
                };
                if let Some(slot) = reg.body_slot(idx) {
                    if let Some(&(rb_h, _)) = self.pool_handles.get(slot as usize) {
                        return (Some(rb_h), idx);
                    }
                }
                return (None, idx);
            }
            (None, exclude_entity)
        }

        #[inline]
        fn wake_body_handle(&mut self, handle: RigidBodyHandle) {
            if let Some(rb) = self.bodies.get_mut(handle) {
                rb.wake_up(true);
            }
            if self.has_stepped {
                self.islands.wake_up(&mut self.bodies, handle, true);
            }
        }

        #[cfg(test)]
        pub fn test_put_body_to_sleep_at(&mut self, entity_id: u32, pos: [f32; 2]) -> bool {
            for (_handle, rb) in self.bodies.iter_mut() {
                if rb.is_dynamic() && (rb.user_data as u32) == entity_id {
                    rb.set_gravity_scale(0.0, false);
                    rb.set_translation(Vector::new(pos[0], pos[1]), false);
                    rb.set_linvel(Vector::ZERO, false);
                    rb.set_angvel(0.0, false);
                    rb.sleep();
                    return true;
                }
            }
            false
        }

        #[cfg(test)]
        pub fn test_projectile_velocity_and_gravity(&self, slot: usize) -> ([f32; 2], f32) {
            let rb = self
                .bodies
                .get(self.projectile_handles[slot])
                .expect("proj");
            let v = rb.linvel();
            ([v.x, v.y], rb.gravity_scale())
        }

        #[cfg(test)]
        pub fn test_apply_dirty_projectile_state(&mut self, slot: usize) {
            if let Some(rb) = self.bodies.get_mut(self.projectile_handles[slot]) {
                rb.set_rotation(Rotation::from_angle(1.25), true);
                rb.add_force(Vector::new(50.0, -25.0), true);
                rb.add_torque(15.0, true);
            }
        }

        #[cfg(test)]
        pub fn test_projectile_rotation_and_force(&self, slot: usize) -> ([f32; 4], [f32; 2], f32) {
            let rb = self
                .bodies
                .get(self.projectile_handles[slot])
                .expect("proj");
            let r = rot2_to_quat(rb.rotation());
            let f = rb.user_force();
            (r, [f.x, f.y], rb.user_torque())
        }
    }

    impl Default for Rapier2DBackend {
        fn default() -> Self {
            Self::new()
        }
    }

    #[inline(always)]
    fn rot2_to_quat(rot: &Rotation) -> [f32; 4] {
        let re = rot.re.clamp(-1.0, 1.0);
        let w = (0.5 * (1.0 + re)).sqrt();
        let z = (0.5 * (1.0 - re)).sqrt().copysign(rot.im);
        [0.0, 0.0, z, w]
    }

    #[inline(always)]
    fn quat_to_rot2_angle(q: [f32; 4]) -> f32 {
        let sq = sanitize_quat(q);
        2.0 * sq[2].atan2(sq[3])
    }

    impl PhysicsBackend for Rapier2DBackend {
        fn init_stress_world(
            &mut self,
            static_boxes: &[StaticBoxColliderDesc; STATIC_SCENE_BOX_COUNT],
            aosoa: &mut AoSoAWorld,
        ) {
            let scene = StaticScene::from_default_boxes(static_boxes);
            self.init_static_scene_with_capacity(&scene, TIER_A_RIGID_BODY_COUNT as usize);
            self.populate_stress_bodies(aosoa);
        }

        fn init_static_scene(&mut self, scene: &StaticScene) {
            self.init_static_scene_with_capacity(scene, TIER_A_RIGID_BODY_COUNT as usize);
        }

        fn init_static_scene_with_capacity(
            &mut self,
            scene: &StaticScene,
            dynamic_capacity: usize,
        ) {
            let dyn_cap = dynamic_capacity.min(TIER_A_RIGID_BODY_COUNT as usize);
            let cap = dyn_cap + scene.shape_count() + 32;
            self.islands = IslandManager::new();
            self.broad_phase = BroadPhaseBvh::new();
            self.narrow_phase = NarrowPhase::new();
            self.bodies = RigidBodySet::new();
            self.colliders = ColliderSet::new();
            self.impulse_joints = ImpulseJointSet::new();
            self.multibody_joints = MultibodyJointSet::new();
            self.soft_bodies = SoftBodySet::new();
            self.ccd_solver = CCDSolver::new();
            self.pool_handles.clear();
            self.dynamic_shapes.clear();
            self.collision_handler.queue.clear();
            self.total_dynamic = 0;
            self.bp_dirty = false;
            self.bp_struct_dirty = false;
            for c in &mut self.chars {
                *c = PooledChar2D::default();
            }
            self.body_to_char.clear();
            for j in &mut self.joint_slots {
                *j = PooledJointSlot2D::default();
            }
            self.active_joint_count = 0;
            self.fixed_root = RigidBodyHandle::invalid();

            self.bodies = RigidBodySet::with_capacity(cap);
            self.colliders = ColliderSet::with_capacity(cap);
            self.projectile_handles = [RigidBodyHandle::invalid(); PROJECTILE_POOL_COUNT as usize];
            self.projectile_cursor = 0;
            self.has_stepped = false;
            self.pre_step_awake.clear();
            if self.pre_step_awake.capacity() < dyn_cap {
                self.pre_step_awake.reserve_exact(dyn_cap);
            }
            self.just_slept.clear();
            if self.just_slept.capacity() < dyn_cap {
                self.just_slept.reserve_exact(dyn_cap);
            }

            self.static_scene = scene.clone();
            self.static_collider_handles.clear();
            self.static_collider_handles
                .resize(scene.shape_count(), None);

            let fixed_root = self.bodies.insert(
                RigidBodyBuilder::fixed()
                    .user_data(u32::MAX as u128)
                    .build(),
            );
            self.fixed_root = fixed_root;

            let is_dim2_scene = scene.is_dim2_scene();
            for (idx, shape) in scene.shapes().iter().enumerate() {
                let is_phys = (shape.flags & GCOL_SHAPE_FLAG_PHYS) != 0;
                let is_sensor = (shape.flags & GCOL_SHAPE_FLAG_SENSOR) != 0;
                if !is_phys && !is_sensor {
                    continue;
                }
                // For legacy 3D-authored boxes running in dim2 build, register colliders whose
                // Z-interval cuts the `Z = 0` plane so floor & pillars at `z = 0` interact identically.
                if !is_dim2_scene && !(shape.aabb_min[2] <= 0.0 && shape.aabb_max[2] >= 0.0) {
                    continue;
                }
                let mat = scene.material(shape.material_id);
                let enabled = scene.is_shape_enabled(idx);
                let mut builder = ColliderBuilder::new(shape.rapier_shape().clone())
                    .position(shape.rapier_pose())
                    .friction(mat.friction)
                    .restitution(mat.restitution)
                    .sensor(is_sensor)
                    .enabled(enabled)
                    .user_data(idx as u128);
                if is_sensor {
                    builder = builder.active_events(ActiveEvents::COLLISION_EVENTS);
                }
                let ch = self.colliders.insert_with_parent(
                    builder.build(),
                    fixed_root,
                    &mut self.bodies,
                );
                self.static_collider_handles[idx] = Some(ch);
            }
            self.sync_broad_phase_zero_dt();
        }

        fn populate_stress_bodies(&mut self, aosoa: &mut AoSoAWorld) {
            let proj_shape = SharedShape::ball(0.30);
            let ball_shape = SharedShape::ball(0.40);
            let box_shape = SharedShape::cuboid(0.40, 0.40);

            for p_idx in 0..PROJECTILE_POOL_COUNT {
                let px = -100.0 + (p_idx as f32) * 2.0;
                let rb = RigidBodyBuilder::dynamic()
                    .translation(Vector::new(px, -50.0))
                    .ccd_enabled(true)
                    .gravity_scale(0.35)
                    .sleeping(true)
                    .user_data(p_idx as u128)
                    .build();
                let h = self.bodies.insert(rb);
                self.colliders.insert_with_parent(
                    ColliderBuilder::new(proj_shape.clone())
                        .density(3.5)
                        .restitution(0.65)
                        .friction(0.3)
                        .build(),
                    h,
                    &mut self.bodies,
                );
                self.projectile_handles[p_idx as usize] = h;
                aosoa.spawn_entity_at(
                    p_idx,
                    [px, -50.0, 0.0],
                    [0.0, 0.0, 0.0, 1.0],
                    0.30,
                    0.45,
                    [0.0; 3],
                    0.0,
                    31,
                    false,
                );
            }

            let awake_start = PROJECTILE_POOL_COUNT;
            let awake_end = PROJECTILE_POOL_COUNT + INITIAL_AWAKE_DYNAMIC_COUNT;
            for entity_id in awake_start..awake_end {
                let local = entity_id - awake_start;
                let col = local % 88;
                let row = local / 88;
                let px = (col as f32 - 43.5) * 2.0;
                let py = 10.0 + (row as f32) * 1.4;
                let rb = RigidBodyBuilder::dynamic()
                    .translation(Vector::new(px, py))
                    .linear_damping(0.15)
                    .angular_damping(0.20)
                    .user_data(entity_id as u128)
                    .build();
                let h = self.bodies.insert(rb);
                let shape = if (local & 1) == 0 {
                    ball_shape.clone()
                } else {
                    box_shape.clone()
                };
                self.colliders.insert_with_parent(
                    ColliderBuilder::new(shape)
                        .density(1.0)
                        .restitution(0.35)
                        .friction(0.55)
                        .build(),
                    h,
                    &mut self.bodies,
                );
                aosoa.spawn_entity_at(
                    entity_id,
                    [px, py, 0.0],
                    [0.0, 0.0, 0.0, 1.0],
                    0.80,
                    0.70,
                    [0.0; 3],
                    0.0,
                    (local & 3) as u8,
                    true,
                );
            }

            for entity_id in awake_end..TIER_A_RIGID_BODY_COUNT {
                let local = entity_id - awake_end;
                let side_idx = local % 4_000;
                let col = side_idx % 80;
                let row = side_idx / 80;
                let px = if local < 4_000 {
                    -195.0 + (col as f32) * 1.2
                } else {
                    100.2 + (col as f32) * 1.2
                };
                let py = 2.5 + (row as f32) * 1.2;

                let rb = RigidBodyBuilder::dynamic()
                    .translation(Vector::new(px, py))
                    .sleeping(true)
                    .user_data(entity_id as u128)
                    .build();
                let h = self.bodies.insert(rb);
                self.colliders.insert_with_parent(
                    ColliderBuilder::new(box_shape.clone())
                        .density(1.2)
                        .restitution(0.25)
                        .friction(0.70)
                        .build(),
                    h,
                    &mut self.bodies,
                );
                aosoa.spawn_entity_at(
                    entity_id,
                    [px, py, 0.0],
                    [0.0, 0.0, 0.0, 1.0],
                    0.80,
                    0.70,
                    [0.0; 3],
                    0.0,
                    4 + ((local & 3) as u8),
                    true,
                );
            }

            self.total_dynamic = TIER_A_RIGID_BODY_COUNT;
            self.sync_broad_phase_zero_dt();
        }

        fn init_dynamic_body_pool(&mut self, body_capacity: u32, shapes: &[DynamicShapeSpec]) {
            let cap = (body_capacity as usize).min(TIER_A_RIGID_BODY_COUNT as usize);
            self.dynamic_shapes.clear();
            let count = shapes.len().min(GAME_MAX_DYNAMIC_SHAPES);
            if count == 0 {
                self.dynamic_shapes.push(PooledShape2D {
                    shape: SharedShape::ball(0.40),
                    density: 1.0,
                    friction: 0.55,
                    restitution: 0.35,
                    flags: 0,
                    phys_material: 0,
                    collision_groups_u32: 0,
                });
            } else {
                self.dynamic_shapes.reserve(count);
                for s in &shapes[..count] {
                    self.dynamic_shapes.push(build_dynamic_shape_2d(s));
                }
            }

            self.pool_handles.clear();
            self.pool_handles.reserve(cap);
            self.body_to_char.clear();
            self.body_to_char.resize(cap, u8::MAX);
            for c in &mut self.chars {
                *c = PooledChar2D::default();
            }
            for j in &mut self.joint_slots {
                *j = PooledJointSlot2D::default();
            }
            self.active_joint_count = 0;
            let default_entry = self.dynamic_shapes[0].clone();
            for entity_id in 0..cap {
                let parked = Vector::new(0.0, -500.0 - (entity_id as f32) * 2.0);
                let rb = RigidBodyBuilder::dynamic()
                    .translation(parked)
                    .enabled(false)
                    .sleeping(true)
                    .user_data(entity_id as u128)
                    .build();
                let rb_h = self.bodies.insert(rb);
                let col = ColliderBuilder::new(default_entry.shape.clone())
                    .density(default_entry.density)
                    .friction(default_entry.friction)
                    .restitution(default_entry.restitution)
                    .enabled(false)
                    .build();
                let col_h = self
                    .colliders
                    .insert_with_parent(col, rb_h, &mut self.bodies);
                self.pool_handles.push((rb_h, col_h));
            }
            self.total_dynamic = cap as u32;
        }

        fn activate_pooled_body(
            &mut self,
            entity_id: u32,
            shape_id: u16,
            pos: [f32; 3],
            quat: [f32; 4],
            collision_events: bool,
            sleeping: bool,
        ) -> bool {
            self.activate_pooled_body_for_entity(
                entity_id,
                entity_id,
                shape_id,
                pos,
                quat,
                collision_events,
                sleeping,
            )
        }

        fn activate_pooled_body_for_entity(
            &mut self,
            pool_slot: u32,
            entity_idx: u32,
            shape_id: u16,
            pos: [f32; 3],
            quat: [f32; 4],
            collision_events: bool,
            sleeping: bool,
        ) -> bool {
            let Some(&(rb_h, col_h)) = self.pool_handles.get(pool_slot as usize) else {
                return false;
            };
            let s_idx = shape_id as usize;
            if s_idx >= self.dynamic_shapes.len() {
                return false;
            }
            let entry = &self.dynamic_shapes[s_idx];
            let sflags = entry.flags;
            let is_sensor = (sflags & SHAPE_FLAG_SENSOR) != 0;
            let new_groups = groups_from_u32_2d(entry.collision_groups_u32);
            if let Some(col) = self.colliders.get_mut(col_h) {
                col.set_shape(entry.shape.clone());
                col.set_density(entry.density);
                col.set_friction(entry.friction);
                col.set_restitution(entry.restitution);
                col.set_sensor(is_sensor);
                if col.collision_groups() != new_groups {
                    col.set_collision_groups(new_groups);
                }
                col.user_data = entry.phys_material as u128;
                col.set_active_events(if collision_events || is_sensor {
                    ActiveEvents::COLLISION_EVENTS
                } else {
                    ActiveEvents::empty()
                });
                col.set_enabled(true);
            }

            let safe_p = sanitize_vec3(pos, [0.0, 2.0, 0.0]);
            let angle = quat_to_rot2_angle(quat);
            let body_type = if (sflags & SHAPE_FLAG_KINEMATIC_POS) != 0 {
                RigidBodyType::KinematicPositionBased
            } else if (sflags & SHAPE_FLAG_KINEMATIC_VEL) != 0 {
                RigidBodyType::KinematicVelocityBased
            } else {
                RigidBodyType::Dynamic
            };
            let ccd = (sflags & SHAPE_FLAG_CCD) != 0;
            let locked = locked_axes_from_bits_2d(sflags as u16);
            if let Some(rb) = self.bodies.get_mut(rb_h) {
                rb.user_data = entity_idx as u128;
                rb.set_body_type(body_type, false);
                rb.enable_ccd(ccd);
                rb.set_locked_axes(locked, false);
                rb.set_linear_damping(0.0);
                rb.set_angular_damping(0.0);
                rb.set_gravity_scale(1.0, false);
                rb.set_enabled(true);
                rb.set_translation(Vector::new(safe_p[0], safe_p[1]), !sleeping);
                rb.set_rotation(Rotation::from_angle(angle), !sleeping);
                rb.set_linvel(Vector::ZERO, false);
                rb.set_angvel(0.0, false);
                rb.reset_forces(false);
                rb.reset_torques(false);
                if sleeping && body_type == RigidBodyType::Dynamic {
                    rb.sleep();
                } else {
                    rb.wake_up(true);
                }
            }
            self.bp_dirty = true;
            self.bp_struct_dirty = true;
            true
        }

        fn deactivate_pooled_body(&mut self, entity_id: u32) -> bool {
            let Some(&(rb_h, col_h)) = self.pool_handles.get(entity_id as usize) else {
                return false;
            };
            if let Some(&c_idx) = self.body_to_char.get(entity_id as usize) {
                if (c_idx as usize) < CHAR_POOL_CAP {
                    self.chars[c_idx as usize] = PooledChar2D::default();
                    self.body_to_char[entity_id as usize] = u8::MAX;
                }
            }
            if self.active_joint_count > 0 {
                for j_slot in &mut self.joint_slots {
                    if j_slot.slot_a == entity_id || j_slot.slot_b == Some(entity_id) {
                        if let Some(jh) = j_slot.handle.take() {
                            self.impulse_joints.remove(jh, false);
                            self.active_joint_count = self.active_joint_count.saturating_sub(1);
                        }
                        *j_slot = PooledJointSlot2D::default();
                    }
                }
            }
            if let Some(col) = self.colliders.get_mut(col_h) {
                col.set_active_events(ActiveEvents::empty());
                col.set_sensor(false);
                col.set_enabled(false);
            }
            if let Some(rb) = self.bodies.get_mut(rb_h) {
                rb.user_data = GAME_NONE_ENTITY as u128;
                rb.set_body_type(RigidBodyType::Dynamic, false);
                rb.enable_ccd(false);
                rb.set_locked_axes(LockedAxes::empty(), false);
                rb.set_linvel(Vector::ZERO, false);
                rb.set_angvel(0.0, false);
                rb.reset_forces(false);
                rb.reset_torques(false);
                rb.set_translation(Vector::new(0.0, -500.0 - (entity_id as f32) * 2.0), false);
                rb.sleep();
                rb.set_enabled(false);
            }
            self.bp_dirty = true;
            self.bp_struct_dirty = true;
            true
        }

        fn teleport_pooled_body(
            &mut self,
            entity_id: u32,
            pos: [f32; 3],
            quat: [f32; 4],
            wake: bool,
        ) -> bool {
            let Some(&(rb_h, _)) = self.pool_handles.get(entity_id as usize) else {
                return false;
            };
            let safe_p = sanitize_vec3(pos, [0.0, 2.0, 0.0]);
            let angle = quat_to_rot2_angle(quat);
            if let Some(rb) = self.bodies.get_mut(rb_h) {
                rb.set_translation(Vector::new(safe_p[0], safe_p[1]), wake);
                rb.set_rotation(Rotation::from_angle(angle), wake);
                if wake {
                    rb.wake_up(true);
                }
                self.bp_dirty = true;
                self.bp_struct_dirty = true;
                true
            } else {
                false
            }
        }

        fn set_body_velocity(
            &mut self,
            entity_id: u32,
            linvel: Option<[f32; 3]>,
            angvel: Option<[f32; 3]>,
        ) -> bool {
            let Some(&(rb_h, _)) = self.pool_handles.get(entity_id as usize) else {
                return false;
            };
            let Some(rb) = self.bodies.get_mut(rb_h) else {
                return false;
            };
            if let Some(lv) = linvel {
                let sv = sanitize_vec3(lv, [0.0; 3]);
                rb.set_linvel(Vector::new(sv[0], sv[1]), true);
            }
            if let Some(av) = angvel {
                let sa = sanitize_vec3(av, [0.0; 3]);
                rb.set_angvel(sa[2], true);
            }
            true
        }

        fn apply_body_impulse(
            &mut self,
            entity_id: u32,
            impulse: [f32; 3],
            point: Option<[f32; 3]>,
        ) -> bool {
            let Some(&(rb_h, _)) = self.pool_handles.get(entity_id as usize) else {
                return false;
            };
            let Some(rb) = self.bodies.get_mut(rb_h) else {
                return false;
            };
            let si = sanitize_vec3(impulse, [0.0; 3]);
            let imp = Vector::new(si[0], si[1]);
            if let Some(pt) = point {
                let sp = sanitize_vec3(pt, [0.0; 3]);
                rb.apply_impulse_at_point(imp, Vector::new(sp[0], sp[1]), true);
            } else {
                rb.apply_impulse(imp, true);
            }
            true
        }

        fn set_gravity(&mut self, gravity: [f32; 3]) {
            let sg = sanitize_vec3(gravity, [0.0, -9.81, 0.0]);
            self.gravity = Vector::new(sg[0], sg[1]);
        }

        fn drain_collision_events(&mut self, out: &mut Vec<PhysicsCollisionEvent>) -> u32 {
            self.collision_handler.queue.drain_into(out)
        }

        fn set_static_group_enabled(&mut self, group_id: u16, enabled: bool, gain_q8: u8) -> bool {
            let changed = self
                .static_scene
                .set_group_state(group_id, enabled, gain_q8);
            if group_id == 0 {
                return false;
            }
            self.wake_scratch.clear();
            let shape_count = self.static_scene.shape_count();
            for idx in 0..shape_count {
                let s = &self.static_scene.shapes()[idx];
                if s.group_id != group_id {
                    continue;
                }
                let Some(ch) = self.static_collider_handles.get(idx).copied().flatten() else {
                    continue;
                };
                if !enabled {
                    for cp in self.narrow_phase.contact_pairs_with(ch) {
                        for h in [cp.collider1, cp.collider2] {
                            if h == ch {
                                continue;
                            }
                            if let Some(col) = self.colliders.get(h) {
                                if let Some(parent) = col.parent() {
                                    if let Some(rb) = self.bodies.get(parent) {
                                        if rb.is_dynamic() && rb.is_sleeping() {
                                            self.wake_scratch.push(parent);
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
                if let Some(col) = self.colliders.get_mut(ch) {
                    col.set_enabled(enabled);
                }
            }
            for i in 0..self.wake_scratch.len() {
                let h = self.wake_scratch[i];
                self.wake_body_handle(h);
            }
            self.wake_scratch.clear();
            self.bp_dirty = true;
            self.bp_struct_dirty = true;
            changed
        }

        #[inline]
        fn static_scene(&self) -> &StaticScene {
            &self.static_scene
        }

        #[inline]
        fn static_scene_mut(&mut self) -> &mut StaticScene {
            &mut self.static_scene
        }

        #[inline]
        fn ground_axes(&self) -> [usize; 2] {
            self.static_scene.ground_axes()
        }

        #[inline]
        fn acoustic_probe_worst_case_rays(&self) -> u32 {
            let base = if self.static_scene.ground_axes()[1] == 1 {
                3
            } else {
                5
            };
            if self.static_scene.has_non_box_thickness_materials() {
                base + 3
            } else {
                base
            }
        }

        #[inline(never)]
        fn step_and_sync_awake(&mut self, dt: f32, aosoa: &mut AoSoAWorld) {
            self.integration_parameters.dt = dt;
            for entity_id in self.just_slept.drain(..) {
                aosoa.snapshot_curr_to_prev_single(entity_id);
            }
            self.pre_step_awake.clear();
            self.pre_step_awake.extend(self.islands.active_bodies());
            for &handle in &self.pre_step_awake {
                if let Some(rb) = self.bodies.get(handle) {
                    if !rb.is_enabled() || rb.is_fixed() {
                        continue;
                    }
                    let entity_id = rb.user_data as u32;
                    if entity_id != u32::MAX {
                        aosoa.snapshot_curr_to_prev_single(entity_id);
                    }
                }
            }
            self.physics_pipeline.step(
                self.gravity,
                &self.integration_parameters,
                &mut self.islands,
                &mut self.broad_phase,
                &mut self.narrow_phase,
                &mut self.bodies,
                &mut self.colliders,
                &mut self.impulse_joints,
                &mut self.multibody_joints,
                &mut self.soft_bodies,
                &mut self.ccd_solver,
                &(),
                &self.collision_handler,
            );
            self.has_stepped = true;
            self.bp_dirty = false;
            self.bp_struct_dirty = false;
            for handle in self.islands.active_bodies() {
                if let Some(rb) = self.bodies.get(handle) {
                    if !rb.is_enabled() || rb.is_fixed() {
                        continue;
                    }
                    let entity_id = rb.user_data as u32;
                    if entity_id == u32::MAX {
                        continue;
                    }
                    let t = rb.translation();
                    let q = rot2_to_quat(rb.rotation());
                    let speed_pad = (rb.linvel().length() * dt).min(2.5);
                    aosoa.write_awake_pose(entity_id, [t.x, t.y, 0.0], q, speed_pad);
                }
            }
            for &handle in &self.pre_step_awake {
                if let Some(rb) = self.bodies.get(handle) {
                    if rb.is_enabled() && rb.is_sleeping() {
                        let entity_id = rb.user_data as u32;
                        if entity_id == u32::MAX {
                            continue;
                        }
                        let t = rb.translation();
                        let q = rot2_to_quat(rb.rotation());
                        aosoa.write_awake_pose(entity_id, [t.x, t.y, 0.0], q, 0.0);
                        self.just_slept.push(entity_id);
                    }
                }
            }
        }

        #[inline(never)]
        fn sync_ai_velocities(
            &mut self,
            aosoa: &AoSoAWorld,
            entities: Option<&EntityRegistry>,
            ai: &AiWorld,
            _use_xy: bool,
        ) {
            let Some(reg) = entities else {
                return;
            };
            ai.factions.mask_ai_active.for_each_entity(|eid| {
                let Some(slot) = reg.body_slot(eid) else {
                    return;
                };
                let Some(&(rb_h, _)) = self.pool_handles.get(slot as usize) else {
                    return;
                };
                let Some(rb) = self.bodies.get_mut(rb_h) else {
                    return;
                };
                if !rb.is_enabled() || !rb.is_dynamic() {
                    return;
                }
                let idx = eid as usize;
                if ai.hot.state[idx] == AI_STATE_DEAD {
                    if rb.linvel().length_squared() > 1.0e-4 {
                        rb.set_linvel(Vector::ZERO, false);
                    }
                    return;
                }
                let c = idx >> 2;
                let l = idx & 3;
                let m = &aosoa.motion[c];
                let dv = ai.hot.desired_vel(idx);
                let mut vx = m.vel_x[l];
                let mut vy = m.vel_y[l];
                if vx == 0.0 && vy == 0.0 && (dv[0] != 0.0 || dv[1] != 0.0) {
                    vx = dv[0];
                    vy = dv[1];
                }
                let wake = (vx * vx + vy * vy) > 1.0e-4;
                if !wake && rb.is_sleeping() {
                    return;
                }
                let target_v = Vector::new(vx, vy);
                if (rb.linvel() - target_v).length_squared() > 1.0e-6 || wake {
                    rb.set_linvel(target_v, wake);
                }
            });
        }

        fn fire_projectile(
            &mut self,
            origin: [f32; 3],
            velocity: [f32; 3],
            aosoa: &mut AoSoAWorld,
        ) -> u32 {
            let slot = self.projectile_cursor % (PROJECTILE_POOL_COUNT as usize);
            self.projectile_cursor = self.projectile_cursor.wrapping_add(1);
            let handle = self.projectile_handles[slot];
            let entity_id = slot as u32;

            let safe_origin = sanitize_vec3(origin, [0.0, 2.0, 0.0]);
            let safe_vel = sanitize_vec3(velocity, [0.0; 3]);

            // When running an authored DIM2 XY scene, use XY coordinates verbatim;
            // on the legacy 3D-authored arena in dim2 builds, project -Z forward aim onto +X.
            let (vx2, vy2, spawn_y) = if self.static_scene.is_dim2_scene() {
                (safe_vel[0], safe_vel[1], safe_origin[1])
            } else {
                let horiz_speed = (safe_vel[0] * safe_vel[0] + safe_vel[2] * safe_vel[2]).sqrt();
                let vx = if safe_vel[0].abs() >= safe_vel[2].abs() {
                    horiz_speed.copysign(safe_vel[0])
                } else {
                    horiz_speed.copysign(-safe_vel[2])
                };
                (vx, safe_vel[1], safe_origin[1].max(0.5))
            };
            let spawn_x = safe_origin[0];

            if let Some(rb) = self.bodies.get_mut(handle) {
                rb.set_translation(Vector::new(spawn_x, spawn_y), true);
                rb.set_rotation(Default::default(), true);
                rb.set_linvel(Vector::new(vx2, vy2), true);
                rb.set_angvel(0.0, true);
                rb.reset_forces(false);
                rb.reset_torques(false);
                rb.wake_up(true);
            }
            aosoa.teleport_entity(
                entity_id,
                [spawn_x, spawn_y, 0.0],
                [0.0, 0.0, 0.0, 1.0],
                true,
            );
            entity_id
        }

        #[inline]
        fn cast_acoustic_ray(
            &self,
            origin: [f32; 3],
            dir_norm: [f32; 3],
            max_dist: f32,
        ) -> Option<AcousticRayHit> {
            self.static_scene
                .cast_acoustic_ray_with_thickness(origin, dir_norm, max_dist, true)
                .0
        }

        #[inline]
        fn cast_acoustic_ray_with_thickness(
            &self,
            origin: [f32; 3],
            dir_norm: [f32; 3],
            max_dist: f32,
            measure_thickness: bool,
        ) -> (Option<AcousticRayHit>, u32) {
            self.static_scene.cast_acoustic_ray_with_thickness(
                origin,
                dir_norm,
                max_dist,
                measure_thickness,
            )
        }

        #[inline]
        fn total_dynamic_bodies(&self) -> u32 {
            self.total_dynamic
        }

        #[inline]
        fn awake_body_count(&self) -> u32 {
            if self.has_stepped {
                self.islands.num_active_bodies() as u32
            } else {
                self.bodies
                    .iter()
                    .filter(|(_, rb)| rb.is_dynamic() && !rb.is_sleeping())
                    .count() as u32
            }
        }

        fn execute_physics_queries(
            &mut self,
            buf: &mut PhysicsQueryBuffer,
            entities: Option<&EntityRegistry>,
            hierarchy: Option<&TransformHierarchy>,
            arena: &mut FrameBumpArena,
            tick: u32,
        ) -> u32 {
            self.sync_broad_phase_if_dirty();
            if buf.header.magic != PHYSICS_QUERY_MAGIC
                || buf.header.abi_version != gerry_abi::GERRY_ABI_VERSION
            {
                buf.header.hit_count = 0;
                buf.header.dropped_hits = 0;
                buf.header.req_cap = PHYSICS_QUERY_REQ_CAP as u32;
                buf.header.hit_cap = PHYSICS_QUERY_HIT_CAP as u32;
                buf.header.tick = tick;
                return 0;
            }
            let req_count = (buf.header.req_count as usize).min(PHYSICS_QUERY_REQ_CAP);
            buf.header.req_cap = PHYSICS_QUERY_REQ_CAP as u32;
            buf.header.hit_cap = PHYSICS_QUERY_HIT_CAP as u32;
            buf.header.hit_count = 0;
            buf.header.dropped_hits = 0;
            buf.header.tick = tick;

            let mut hit_written = 0usize;
            let mut dropped = 0u32;

            for req_idx in 0..req_count {
                let req = buf.requests[req_idx];
                if req.kind == PHYSICS_QUERY_NONE {
                    continue;
                }
                if req.kind == PHYSICS_QUERY_BOX_CAST {
                    let hx = req.shape_extents[0].max(1.0e-4);
                    let hy = req.shape_extents[1].max(1.0e-4);
                    if let Some(cub) = self.box_cast_scratch.make_mut().as_cuboid_mut() {
                        cub.half_extents = Vector::new(hx, hy);
                    }
                }
                let dyn_only = (req.flags & PQ_FLAG_DYNAMIC_ONLY) != 0;
                let (rb_excl, exclude_idx) =
                    self.exclude_rb_for_entity_2d(req.exclude_entity, entities);
                let pred = |_: ColliderHandle, co: &Collider| -> bool {
                    if !co.is_enabled() {
                        return false;
                    }
                    if let Some(p) = co.parent() {
                        if let Some(rb) = self.bodies.get(p) {
                            if dyn_only
                                && (rb.is_fixed()
                                    || (rb.is_kinematic()
                                        && co.collision_groups().filter == Group::NONE))
                            {
                                return false;
                            }
                            if exclude_idx != u32::MAX && !rb.is_fixed() {
                                let e_idx = rb.user_data as u32;
                                if e_idx == exclude_idx
                                    || hierarchy
                                        .is_some_and(|h| h.is_descendant_of(e_idx, exclude_idx))
                                {
                                    return false;
                                }
                            }
                        } else if dyn_only {
                            return false;
                        }
                    } else if dyn_only {
                        return false;
                    }
                    true
                };
                let mut filter = QueryFilter::default().predicate(&pred);
                if (req.flags & PQ_FLAG_INCLUDE_SENSORS) == 0 {
                    filter = filter.exclude_sensors();
                }
                if (req.flags & PQ_FLAG_STATIC_ONLY) != 0 {
                    filter.flags |= QueryFilterFlags::ONLY_FIXED;
                } else if (req.flags & PQ_FLAG_DYNAMIC_ONLY) != 0 {
                    filter.flags |= QueryFilterFlags::EXCLUDE_FIXED;
                }
                if req.groups_u32 != 0 {
                    let (m, f) = gerry_abi::unpack_collision_groups(req.groups_u32);
                    filter = filter.groups(InteractionGroups::new(
                        Group::from_bits_truncate(m as u32),
                        Group::from_bits_truncate(f as u32),
                        InteractionTestMode::And,
                    ));
                }
                if let Some(rb_h) = rb_excl {
                    filter = filter.exclude_rigid_body(rb_h);
                }

                let qp = self.broad_phase.as_query_pipeline(
                    self.narrow_phase.query_dispatcher(),
                    &self.bodies,
                    &self.colliders,
                    filter,
                );
                let solid = (req.flags & PQ_FLAG_SOLID) != 0;
                let safe_o = sanitize_vec3(req.origin, [0.0; 3]);
                let origin = Vector::new(safe_o[0], safe_o[1]);
                let max_toi = if req.max_toi.is_finite() && req.max_toi > 0.0 {
                    req.max_toi
                } else {
                    1.0e6
                };

                match req.kind {
                    PHYSICS_QUERY_RAY_CLOSEST | PHYSICS_QUERY_RAY_ANY => {
                        let d = sanitize_vec3(req.dir, [1.0, 0.0, 0.0]);
                        let dv = Vector::new(d[0], d[1]);
                        let dlen_sq = dv.length_squared();
                        if dlen_sq <= 1.0e-12 {
                            continue;
                        }
                        let dir_norm = dv / dlen_sq.sqrt();
                        let ray = Ray::new(origin, dir_norm);
                        if req.kind == PHYSICS_QUERY_RAY_CLOSEST {
                            if let Some((col_h, hit)) =
                                qp.cast_ray_and_get_normal(&ray, max_toi, solid)
                            {
                                let pt = ray.point_at(hit.time_of_impact);
                                let started_inside = hit.time_of_impact <= 0.0
                                    && hit.normal.length_squared() < 1.0e-6;
                                if hit_written < PHYSICS_QUERY_HIT_CAP {
                                    let mut out_hit = self.resolve_hit_2d(
                                        col_h,
                                        hit.time_of_impact,
                                        [pt.x, pt.y, 0.0],
                                        [hit.normal.x, hit.normal.y, 0.0],
                                        started_inside,
                                        req_idx as u32,
                                        entities,
                                    );
                                    out_hit.triangle_idx = match hit.feature {
                                        rapier2d::parry::shape::FeatureId::Face(id) => id,
                                        _ => u32::MAX,
                                    };
                                    buf.hits[hit_written] = out_hit;
                                    hit_written += 1;
                                } else {
                                    dropped = dropped.saturating_add(1);
                                }
                            }
                        } else if let Some((col_h, toi)) = qp.cast_ray(&ray, max_toi, solid) {
                            let pt = ray.point_at(toi);
                            if hit_written < PHYSICS_QUERY_HIT_CAP {
                                buf.hits[hit_written] = self.resolve_hit_2d(
                                    col_h,
                                    toi,
                                    [pt.x, pt.y, 0.0],
                                    [0.0; 3],
                                    toi <= 0.0,
                                    req_idx as u32,
                                    entities,
                                );
                                hit_written += 1;
                            } else {
                                dropped = dropped.saturating_add(1);
                            }
                        }
                    }

                    PHYSICS_QUERY_SPHERE_CAST
                    | PHYSICS_QUERY_CAPSULE_CAST
                    | PHYSICS_QUERY_BOX_CAST => {
                        let d = sanitize_vec3(req.dir, [0.0, -1.0, 0.0]);
                        let dv = Vector::new(d[0], d[1]);
                        let dlen_sq = dv.length_squared();
                        if dlen_sq <= 1.0e-12 {
                            continue;
                        }
                        let dir_norm = dv / dlen_sq.sqrt();
                        let dq = req.decoded_quat();
                        let angle = 2.0 * dq[2].atan2(dq[3]);
                        let pose = Pose::from_parts(origin, Rotation::from_angle(angle));
                        let opts = rapier2d::parry::query::ShapeCastOptions {
                            max_time_of_impact: max_toi,
                            target_distance: 0.0,
                            stop_at_penetration: true,
                            compute_impact_geometry_on_penetration: true,
                        };
                        let cast_res = match req.kind {
                            PHYSICS_QUERY_SPHERE_CAST => {
                                let r = req.shape_extents[0].max(1.0e-4);
                                let ball = Ball::new(r);
                                qp.cast_shape(&pose, dir_norm, &ball, opts)
                            }
                            PHYSICS_QUERY_CAPSULE_CAST => {
                                let r = req.shape_extents[0].max(1.0e-4);
                                let hh = req.shape_extents[1].max(1.0e-4);
                                let cap = Capsule::new_y(hh, r);
                                qp.cast_shape(&pose, dir_norm, &cap, opts)
                            }
                            PHYSICS_QUERY_BOX_CAST => {
                                qp.cast_shape(&pose, dir_norm, self.box_cast_scratch.as_ref(), opts)
                            }
                            _ => None,
                        };
                        if let Some((col_h, hit)) = cast_res {
                            let started_inside = matches!(
                                hit.status,
                                rapier2d::parry::query::ShapeCastStatus::PenetratingOrWithinTargetDist
                            ) || hit.time_of_impact <= 0.0;
                            if hit_written < PHYSICS_QUERY_HIT_CAP {
                                buf.hits[hit_written] = self.resolve_hit_2d(
                                    col_h,
                                    hit.time_of_impact,
                                    [hit.witness1.x, hit.witness1.y, 0.0],
                                    [hit.normal1.x, hit.normal1.y, 0.0],
                                    started_inside,
                                    req_idx as u32,
                                    entities,
                                );
                                hit_written += 1;
                            } else {
                                dropped = dropped.saturating_add(1);
                            }
                        }
                    }

                    PHYSICS_QUERY_SPHERE_OVERLAP => {
                        let radius = if req.shape_extents[0] > 0.0 {
                            req.shape_extents[0]
                        } else if req.max_toi > 0.0 {
                            req.max_toi
                        } else {
                            0.5
                        };
                        let req_max = if req.max_hits == 0 {
                            PHYSICS_QUERY_HIT_CAP
                        } else {
                            (req.max_hits as usize).min(PHYSICS_QUERY_HIT_CAP)
                        };
                        let pose = Pose::from_translation(origin);
                        let ball = Ball::new(radius.max(1.0e-4));
                        let mark = arena.mark();
                        if let Some(scratch) = arena.alloc_uninit_slice::<PhysicsQueryHit>(req_max)
                        {
                            let mut local_count = 0usize;
                            for (col_h, col) in qp.intersect_shape(pose, &ball) {
                                if local_count >= req_max {
                                    dropped = dropped.saturating_add(1);
                                    continue;
                                }
                                let t = col.translation();
                                let diff = t - origin;
                                let dist = diff.length();
                                let nrm = if dist > 1.0e-5 {
                                    let inv = 1.0 / dist;
                                    [diff.x * inv, diff.y * inv, 0.0]
                                } else {
                                    [0.0, 1.0, 0.0]
                                };
                                let hit = self.resolve_hit_2d(
                                    col_h,
                                    dist,
                                    [t.x, t.y, 0.0],
                                    nrm,
                                    true,
                                    req_idx as u32,
                                    entities,
                                );
                                scratch[local_count].write(hit);
                                local_count += 1;
                            }
                            let init_slice = unsafe {
                                core::slice::from_raw_parts_mut(
                                    scratch.as_mut_ptr() as *mut PhysicsQueryHit,
                                    local_count,
                                )
                            };
                            init_slice.sort_unstable_by(|a, b| {
                                a.toi
                                    .total_cmp(&b.toi)
                                    .then_with(|| a.entity_handle.cmp(&b.entity_handle))
                                    .then_with(|| a.static_shape_idx.cmp(&b.static_shape_idx))
                            });
                            for h in init_slice.iter() {
                                if hit_written < PHYSICS_QUERY_HIT_CAP {
                                    buf.hits[hit_written] = *h;
                                    hit_written += 1;
                                } else {
                                    dropped = dropped.saturating_add(1);
                                }
                            }
                        }
                        arena.rewind(mark);
                    }

                    PHYSICS_QUERY_POINT_PROJECT => {
                        let max_dist = if req.max_toi.is_finite() && req.max_toi > 0.0 {
                            req.max_toi
                        } else {
                            1.0e6
                        };
                        let mut best: Option<(ColliderHandle, [f32; 3], bool, f32)> = None;
                        let radii = [
                            max_dist.min(16.0),
                            max_dist.min(128.0),
                            max_dist.min(1024.0),
                            max_dist,
                        ];
                        for (ri, &r) in radii.iter().enumerate() {
                            if ri > 0 && r <= radii[ri - 1] {
                                continue;
                            }
                            let aabb = rapier2d::parry::bounding_volume::Aabb::from_half_extents(
                                origin,
                                Vector::splat(r),
                            );
                            for (col_h, col) in qp.intersect_aabb_conservative(aabb) {
                                let cpos = col.position();
                                let (wp, is_inside) = match col.shape().as_typed_shape() {
                                    rapier2d::parry::shape::TypedShape::Cuboid(cub) => {
                                        let lp =
                                            cpos.rotation.inverse() * (origin - cpos.translation);
                                        let he = cub.half_extents;
                                        let inside = lp.x.abs() <= he.x && lp.y.abs() <= he.y;
                                        let local_proj = if !inside || solid {
                                            Vector::new(
                                                lp.x.clamp(-he.x, he.x),
                                                lp.y.clamp(-he.y, he.y),
                                            )
                                        } else {
                                            let dx = he.x - lp.x.abs();
                                            let dy = he.y - lp.y.abs();
                                            if dx <= dy {
                                                Vector::new(
                                                    if lp.x >= 0.0 { he.x } else { -he.x },
                                                    lp.y,
                                                )
                                            } else {
                                                Vector::new(
                                                    lp.x,
                                                    if lp.y >= 0.0 { he.y } else { -he.y },
                                                )
                                            }
                                        };
                                        (cpos.translation + cpos.rotation * local_proj, inside)
                                    }
                                    _ => {
                                        let p = col.shape().project_point(cpos, origin, solid);
                                        (p.point, p.is_inside)
                                    }
                                };
                                let dist = (origin - wp).length();
                                if dist <= max_dist {
                                    let take = match best {
                                        None => true,
                                        Some((bh, _, _, bd)) => {
                                            dist < bd
                                                || (dist == bd
                                                    && col_h.into_raw_parts() < bh.into_raw_parts())
                                        }
                                    };
                                    if take {
                                        best = Some((col_h, [wp.x, wp.y, 0.0], is_inside, dist));
                                    }
                                }
                            }
                            if let Some((_, _, _, bd)) = best {
                                if bd <= r {
                                    break;
                                }
                            }
                        }
                        if let Some((col_h, pt, is_inside, dist)) = best {
                            let diff = [origin.x - pt[0], origin.y - pt[1]];
                            let nrm = if dist > 1.0e-5 {
                                let inv = 1.0 / dist;
                                [diff[0] * inv, diff[1] * inv, 0.0]
                            } else {
                                [0.0, 1.0, 0.0]
                            };
                            if hit_written < PHYSICS_QUERY_HIT_CAP {
                                buf.hits[hit_written] = self.resolve_hit_2d(
                                    col_h,
                                    dist,
                                    pt,
                                    nrm,
                                    is_inside,
                                    req_idx as u32,
                                    entities,
                                );
                                hit_written += 1;
                            } else {
                                dropped = dropped.saturating_add(1);
                            }
                        }
                    }

                    _ => {}
                }
            }

            buf.header.hit_count = hit_written as u32;
            buf.header.dropped_hits = dropped;
            hit_written as u32
        }

        fn raycast_single(
            &mut self,
            origin: [f32; 3],
            dir: [f32; 3],
            max_toi: f32,
            flags: u32,
            groups_u32: u32,
            exclude_entity: u32,
            entities: Option<&EntityRegistry>,
            hierarchy: Option<&TransformHierarchy>,
        ) -> Option<PhysicsQueryHit> {
            self.sync_broad_phase_if_dirty();
            let d = sanitize_vec3(dir, [1.0, 0.0, 0.0]);
            let dv = Vector::new(d[0], d[1]);
            let dlen_sq = dv.length_squared();
            if dlen_sq <= 1.0e-12 {
                return None;
            }
            let dir_norm = dv / dlen_sq.sqrt();
            let o = sanitize_vec3(origin, [0.0; 3]);
            let ray = Ray::new(Vector::new(o[0], o[1]), dir_norm);
            let toi_limit = if max_toi.is_finite() && max_toi > 0.0 {
                max_toi
            } else {
                1.0e6
            };

            let req_flags = flags as u8;
            let dyn_only = (req_flags & PQ_FLAG_DYNAMIC_ONLY) != 0;
            let (rb_excl, exclude_idx) = self.exclude_rb_for_entity_2d(exclude_entity, entities);
            let pred = |_: ColliderHandle, co: &Collider| -> bool {
                if !co.is_enabled() {
                    return false;
                }
                if let Some(p) = co.parent() {
                    if let Some(rb) = self.bodies.get(p) {
                        if dyn_only
                            && (rb.is_fixed()
                                || (rb.is_kinematic()
                                    && co.collision_groups().filter == Group::NONE))
                        {
                            return false;
                        }
                        if exclude_idx != u32::MAX && !rb.is_fixed() {
                            let e_idx = rb.user_data as u32;
                            if e_idx == exclude_idx
                                || hierarchy.is_some_and(|h| h.is_descendant_of(e_idx, exclude_idx))
                            {
                                return false;
                            }
                        }
                    } else if dyn_only {
                        return false;
                    }
                } else if dyn_only {
                    return false;
                }
                true
            };
            let mut filter = QueryFilter::default().predicate(&pred);
            if (req_flags & PQ_FLAG_INCLUDE_SENSORS) == 0 {
                filter = filter.exclude_sensors();
            }
            if (req_flags & PQ_FLAG_STATIC_ONLY) != 0 {
                filter.flags |= QueryFilterFlags::ONLY_FIXED;
            } else if (req_flags & PQ_FLAG_DYNAMIC_ONLY) != 0 {
                filter.flags |= QueryFilterFlags::EXCLUDE_FIXED;
            }
            if groups_u32 != 0 {
                let (m, f) = gerry_abi::unpack_collision_groups(groups_u32);
                filter = filter.groups(InteractionGroups::new(
                    Group::from_bits_truncate(m as u32),
                    Group::from_bits_truncate(f as u32),
                    InteractionTestMode::And,
                ));
            }
            if let Some(rb_h) = rb_excl {
                filter = filter.exclude_rigid_body(rb_h);
            }

            let qp = self.broad_phase.as_query_pipeline(
                self.narrow_phase.query_dispatcher(),
                &self.bodies,
                &self.colliders,
                filter,
            );
            let solid = (req_flags & PQ_FLAG_SOLID) != 0;
            qp.cast_ray_and_get_normal(&ray, toi_limit, solid)
                .map(|(col_h, hit)| {
                    let pt = ray.point_at(hit.time_of_impact);
                    let started_inside =
                        hit.time_of_impact <= 0.0 && hit.normal.length_squared() < 1.0e-6;
                    let mut out_hit = self.resolve_hit_2d(
                        col_h,
                        hit.time_of_impact,
                        [pt.x, pt.y, 0.0],
                        [hit.normal.x, hit.normal.y, 0.0],
                        started_inside,
                        0,
                        entities,
                    );
                    out_hit.triangle_idx = match hit.feature {
                        rapier2d::parry::shape::FeatureId::Face(id) => id,
                        _ => u32::MAX,
                    };
                    out_hit
                })
        }

        fn set_body_config(&mut self, pool_slot: u32, aux16: u16, raw_words: [u32; 6]) -> bool {
            let Some(&(rb_h, col_h)) = self.pool_handles.get(pool_slot as usize) else {
                return false;
            };
            let wake = (aux16 & BODY_CONFIG_FLAG_WAKE) != 0;
            let update_flags = (aux16 & (0x00FF | BODY_CONFIG_FLAG_DYNAMIC)) != 0;

            if update_flags {
                let is_sensor = (aux16 & BODY_CONFIG_FLAG_SENSOR) != 0;
                if let Some(col) = self.colliders.get_mut(col_h) {
                    col.set_sensor(is_sensor);
                    if is_sensor {
                        let ev = col.active_events() | ActiveEvents::COLLISION_EVENTS;
                        col.set_active_events(ev);
                    }
                }
            }
            if (aux16 & BODY_CONFIG_FLAG_APPLY_GROUPS) != 0 {
                let new_groups = groups_from_u32_2d(raw_words[3]);
                if let Some(col) = self.colliders.get_mut(col_h) {
                    if col.collision_groups() != new_groups {
                        col.set_collision_groups(new_groups);
                    }
                }
            }

            if let Some(rb) = self.bodies.get_mut(rb_h) {
                if update_flags {
                    if (aux16 & BODY_CONFIG_FLAG_KINEMATIC_POS) != 0 {
                        rb.set_body_type(RigidBodyType::KinematicPositionBased, wake);
                    } else if (aux16 & BODY_CONFIG_FLAG_KINEMATIC_VEL) != 0 {
                        rb.set_body_type(RigidBodyType::KinematicVelocityBased, wake);
                    } else if (aux16 & BODY_CONFIG_FLAG_DYNAMIC) != 0 {
                        rb.set_body_type(RigidBodyType::Dynamic, wake);
                    }
                    rb.enable_ccd((aux16 & BODY_CONFIG_FLAG_CCD) != 0);
                    rb.set_locked_axes(locked_axes_from_bits_2d(aux16), wake);
                }
                if (aux16 & BODY_CONFIG_FLAG_APPLY_DAMPING) != 0 {
                    let ld = f32::from_bits(raw_words[0]);
                    let ad = f32::from_bits(raw_words[1]);
                    if ld.is_finite() {
                        rb.set_linear_damping(ld.max(0.0));
                    }
                    if ad.is_finite() {
                        rb.set_angular_damping(ad.max(0.0));
                    }
                }
                if (aux16 & BODY_CONFIG_FLAG_APPLY_GRAVITY_SCALE) != 0 {
                    let gs = f32::from_bits(raw_words[2]);
                    if gs.is_finite() {
                        rb.set_gravity_scale(gs, wake);
                    }
                }
                if wake {
                    rb.wake_up(true);
                }
            }
            self.bp_dirty = true;
            self.bp_struct_dirty = true;
            true
        }

        fn char_create(
            &mut self,
            pool_slot: u32,
            shape_id: u16,
            autostep_max_h: f32,
            autostep_min_w: f32,
            max_slope_rad: f32,
            snap_dist: f32,
            offset_m: f32,
            flags: u32,
        ) -> bool {
            let slot_idx = pool_slot as usize;
            if slot_idx >= self.pool_handles.len() || slot_idx >= self.body_to_char.len() {
                return false;
            }
            let Some(shape_entry) = self.dynamic_shapes.get(shape_id as usize) else {
                return false;
            };
            let existing = self.body_to_char[slot_idx] as usize;
            let char_idx = if existing < CHAR_POOL_CAP {
                existing
            } else if let Some(idx) = self.chars.iter().position(|c| !c.active) {
                idx
            } else {
                return false;
            };

            let offset = if offset_m.is_finite() && offset_m > 1.0e-4 {
                offset_m
            } else {
                0.02
            };
            let autostep = if autostep_max_h.is_finite() && autostep_max_h > 0.0 {
                let min_w = if autostep_min_w.is_finite() && autostep_min_w > 0.0 {
                    autostep_min_w
                } else {
                    0.25
                };
                Some(rapier2d::control::CharacterAutostep {
                    max_height: rapier2d::control::CharacterLength::Absolute(autostep_max_h),
                    min_width: rapier2d::control::CharacterLength::Absolute(min_w),
                    include_dynamic_bodies: (flags & (1 << 1)) == 0,
                })
            } else {
                None
            };
            let snap_to_ground = if snap_dist.is_finite() && snap_dist > 0.0 {
                Some(rapier2d::control::CharacterLength::Absolute(snap_dist))
            } else {
                None
            };
            let max_slope = if max_slope_rad.is_finite() && max_slope_rad > 0.0 {
                max_slope_rad
            } else {
                core::f32::consts::FRAC_PI_4
            };
            let controller = rapier2d::control::KinematicCharacterController {
                up: Vector::Y,
                offset: rapier2d::control::CharacterLength::Absolute(offset),
                slide: (flags & (1 << 2)) == 0,
                autostep,
                max_slope_climb_angle: max_slope,
                min_slope_slide_angle: max_slope,
                snap_to_ground,
                normal_nudge_factor: 1.0e-4,
            };

            self.chars[char_idx] = PooledChar2D {
                active: true,
                shape: shape_entry.shape.clone(),
                controller,
                last_translation: [0.0; 3],
                grounded: false,
                sliding_down_slope: false,
            };
            self.body_to_char[slot_idx] = char_idx as u8;
            true
        }

        fn char_move(&mut self, pool_slot: u32, delta: [f32; 3], dt: f32) -> bool {
            let slot_idx = pool_slot as usize;
            let Some(&char_idx_u8) = self.body_to_char.get(slot_idx) else {
                return false;
            };
            let char_idx = char_idx_u8 as usize;
            if char_idx >= CHAR_POOL_CAP || !self.chars[char_idx].active {
                return false;
            }
            if self.bp_struct_dirty {
                self.sync_broad_phase_zero_dt();
            }
            let &(rb_h, col_h) = &self.pool_handles[slot_idx];
            let Some(rb) = self.bodies.get(rb_h) else {
                return false;
            };
            let current_pose = *rb.position();
            let col_groups = self
                .colliders
                .get(col_h)
                .map(|c| c.collision_groups())
                .unwrap_or_default();

            let safe_d = sanitize_vec3(delta, [0.0; 3]);
            let desired = Vector::new(safe_d[0], safe_d[1]);
            let eff = {
                let pred = |_: ColliderHandle, co: &Collider| co.is_enabled();
                let filter = QueryFilter::default()
                    .exclude_rigid_body(rb_h)
                    .exclude_sensors()
                    .groups(col_groups)
                    .predicate(&pred);
                let qp = self.broad_phase.as_query_pipeline(
                    self.narrow_phase.query_dispatcher(),
                    &self.bodies,
                    &self.colliders,
                    filter,
                );
                let cslot = &self.chars[char_idx];
                cslot.controller.move_shape(
                    dt.max(1.0e-6),
                    &qp,
                    &*cslot.shape,
                    &current_pose,
                    desired,
                    |_| {},
                )
            };

            let new_t = current_pose.translation + eff.translation;
            if let Some(rb_mut) = self.bodies.get_mut(rb_h) {
                rb_mut.set_translation(new_t, true);
                rb_mut.wake_up(true);
            }
            self.bp_dirty = true;
            let cslot = &mut self.chars[char_idx];
            cslot.last_translation = [eff.translation.x, eff.translation.y, 0.0];
            cslot.grounded = eff.grounded;
            cslot.sliding_down_slope = eff.is_sliding_down_slope;
            true
        }

        fn char_remove(&mut self, pool_slot: u32) -> bool {
            let slot_idx = pool_slot as usize;
            let Some(&char_idx_u8) = self.body_to_char.get(slot_idx) else {
                return false;
            };
            let char_idx = char_idx_u8 as usize;
            if char_idx >= CHAR_POOL_CAP || !self.chars[char_idx].active {
                return false;
            }
            self.chars[char_idx] = PooledChar2D::default();
            self.body_to_char[slot_idx] = u8::MAX;
            true
        }

        fn char_state(&self, pool_slot: u32) -> Option<([f32; 3], [f32; 3], bool, bool)> {
            let slot_idx = pool_slot as usize;
            let &char_idx_u8 = self.body_to_char.get(slot_idx)?;
            let char_idx = char_idx_u8 as usize;
            if char_idx >= CHAR_POOL_CAP || !self.chars[char_idx].active {
                return None;
            }
            let &(rb_h, _) = self.pool_handles.get(slot_idx)?;
            let rb = self.bodies.get(rb_h)?;
            let t = rb.translation();
            let cslot = &self.chars[char_idx];
            Some((
                [t.x, t.y, 0.0],
                cslot.last_translation,
                cslot.grounded,
                cslot.sliding_down_slope,
            ))
        }

        fn joint_create(
            &mut self,
            joint_slot: u16,
            slot_a: u32,
            slot_b: Option<u32>,
            kind: u8,
            payload: JointPayload,
        ) -> bool {
            let j_idx = joint_slot as usize;
            if j_idx >= JOINT_POOL_CAP {
                return false;
            }
            let Some(&(rb_a, _)) = self.pool_handles.get(slot_a as usize) else {
                return false;
            };
            let rb_b = match slot_b {
                Some(sb) => {
                    let Some(&(h, _)) = self.pool_handles.get(sb as usize) else {
                        return false;
                    };
                    h
                }
                None => self.ensure_fixed_root_2d(),
            };
            if rb_a == rb_b {
                return false;
            }
            if let Some(old_h) = self.joint_slots[j_idx].handle.take() {
                self.impulse_joints.remove(old_h, false);
                self.active_joint_count = self.active_joint_count.saturating_sub(1);
            }

            let raw_a = sanitize_vec3(payload.anchor_a, [0.0; 3]);
            let anc_in = Vector::new(raw_a[0], raw_a[1]);
            let world_anchor = (payload.joint_flags & JOINT_FLAG_WORLD_ANCHOR) != 0;
            let contacts = (payload.joint_flags & JOINT_FLAG_CONTACTS_ENABLED) != 0;
            let wake = (payload.joint_flags & JOINT_FLAG_WAKE_BODIES) != 0;

            let pos_a = *self.bodies[rb_a].position();
            let pos_b = *self.bodies[rb_b].position();
            let (local_a1, local_a2) = if world_anchor {
                let la1 = pos_a.rotation.inverse() * (anc_in - pos_a.translation);
                let la2 = pos_b.rotation.inverse() * (anc_in - pos_b.translation);
                (la1, la2)
            } else {
                let world_p = pos_a.translation + pos_a.rotation * anc_in;
                let la2 = pos_b.rotation.inverse() * (world_p - pos_b.translation);
                (anc_in, la2)
            };

            let ax_raw = Vector::new(
                (payload.axis_snorm16[0] as f32) / 32767.0,
                (payload.axis_snorm16[1] as f32) / 32767.0,
            );
            let ax_len_sq = ax_raw.length_squared();
            let axis_in = if ax_len_sq > 1.0e-6 {
                ax_raw / ax_len_sq.sqrt()
            } else {
                Vector::X
            };
            let local_axis = if world_anchor {
                (pos_a.rotation.inverse() * axis_in).normalize_or(Vector::X)
            } else {
                axis_in
            };

            let generic: GenericJoint = match kind {
                JOINT_KIND_FIXED => FixedJointBuilder::new()
                    .local_anchor1(local_a1)
                    .local_anchor2(local_a2)
                    .contacts_enabled(contacts)
                    .build()
                    .into(),
                JOINT_KIND_REVOLUTE | JOINT_KIND_SPHERICAL => RevoluteJointBuilder::new()
                    .local_anchor1(local_a1)
                    .local_anchor2(local_a2)
                    .contacts_enabled(contacts)
                    .build()
                    .into(),
                JOINT_KIND_PRISMATIC => PrismaticJointBuilder::new(local_axis)
                    .local_anchor1(local_a1)
                    .local_anchor2(local_a2)
                    .contacts_enabled(contacts)
                    .build()
                    .into(),
                JOINT_KIND_SPRING => {
                    let wp1 = pos_a.translation + pos_a.rotation * local_a1;
                    let wp2 = pos_b.translation + pos_b.rotation * local_a2;
                    let rest = wp1.distance(wp2);
                    SpringJointBuilder::new(rest, 100.0, 5.0)
                        .local_anchor1(local_a1)
                        .local_anchor2(local_a2)
                        .contacts_enabled(contacts)
                        .build()
                        .into()
                }
                _ => return false,
            };

            let jh = self.impulse_joints.insert(rb_a, rb_b, generic, wake);
            self.joint_slots[j_idx] = PooledJointSlot2D {
                handle: Some(jh),
                slot_a,
                slot_b,
                kind,
            };
            self.active_joint_count = self.active_joint_count.saturating_add(1);
            true
        }

        fn joint_set_motor(&mut self, joint_slot: u16, flags: u8, raw_words: [u32; 6]) -> bool {
            let j_idx = joint_slot as usize;
            let Some(slot) = self.joint_slots.get(j_idx).copied() else {
                return false;
            };
            let Some(jh) = slot.handle else {
                return false;
            };
            let Some(joint) = self.impulse_joints.get_mut(jh, true) else {
                return false;
            };
            let axis = match slot.kind {
                JOINT_KIND_PRISMATIC | JOINT_KIND_SPRING => JointAxis::LinX,
                _ => JointAxis::AngX,
            };

            if flags == 0 {
                let target_pos = f32::from_bits(raw_words[0]);
                let target_vel = f32::from_bits(raw_words[1]);
                let stiffness = f32::from_bits(raw_words[2]);
                let damping = f32::from_bits(raw_words[3]);
                let max_force = f32::from_bits(raw_words[4]);
                let motor_flags = raw_words[5];
                let model = if (motor_flags & 1) != 0 {
                    MotorModel::ForceBased
                } else {
                    MotorModel::AccelerationBased
                };
                joint.data.set_motor_model(axis, model);
                joint.data.set_motor(
                    axis,
                    if target_pos.is_finite() {
                        target_pos
                    } else {
                        0.0
                    },
                    if target_vel.is_finite() {
                        target_vel
                    } else {
                        0.0
                    },
                    if stiffness.is_finite() {
                        stiffness.max(0.0)
                    } else {
                        0.0
                    },
                    if damping.is_finite() {
                        damping.max(0.0)
                    } else {
                        0.0
                    },
                );
                if max_force.is_finite() && max_force > 0.0 {
                    joint.data.set_motor_max_force(axis, max_force);
                }
                true
            } else if flags == 1 {
                let min_v = f32::from_bits(raw_words[0]);
                let max_v = f32::from_bits(raw_words[1]);
                let bx = f32::from_bits(raw_words[2]);
                let by = f32::from_bits(raw_words[3]);
                let sub_flags = raw_words[5];
                let apply_limits = if sub_flags == 0 {
                    min_v.is_finite()
                        && max_v.is_finite()
                        && min_v <= max_v
                        && (min_v != 0.0 || max_v != 0.0)
                } else {
                    (sub_flags & 1) != 0 && min_v.is_finite() && max_v.is_finite() && min_v <= max_v
                };
                if apply_limits {
                    joint.data.set_limits(axis, [min_v, max_v]);
                }
                let apply_anchor = if sub_flags == 0 {
                    bx != 0.0 || by != 0.0
                } else {
                    (sub_flags & 2) != 0
                };
                if apply_anchor {
                    let s = sanitize_vec3([bx, by, 0.0], [0.0; 3]);
                    joint.data.set_local_anchor2(Vector::new(s[0], s[1]));
                }
                true
            } else {
                false
            }
        }

        fn joint_remove(&mut self, joint_slot: u16) -> bool {
            let j_idx = joint_slot as usize;
            let Some(slot) = self.joint_slots.get_mut(j_idx) else {
                return false;
            };
            let Some(jh) = slot.handle.take() else {
                return false;
            };
            self.impulse_joints.remove(jh, true);
            self.active_joint_count = self.active_joint_count.saturating_sub(1);
            *slot = PooledJointSlot2D::default();
            true
        }

        fn step_capsule_character(
            &mut self,
            center_pos: [f32; 3],
            desired_translation: [f32; 3],
            radius: f32,
            half_height: f32,
            autostep_max_h: f32,
            autostep_min_w: f32,
            snap_to_ground_m: f32,
            dt: f32,
        ) -> ([f32; 3], bool, bool) {
            self.sync_broad_phase_if_dirty();
            let pred = |_: ColliderHandle, co: &Collider| co.is_enabled();
            let mut filter = QueryFilter::default().exclude_sensors().predicate(&pred);
            filter.flags |= QueryFilterFlags::ONLY_FIXED;
            let qp = self.broad_phase.as_query_pipeline(
                self.narrow_phase.query_dispatcher(),
                &self.bodies,
                &self.colliders,
                filter,
            );
            let controller = rapier2d::control::KinematicCharacterController {
                up: Vector::Y,
                offset: rapier2d::control::CharacterLength::Absolute(0.02),
                slide: true,
                autostep: if autostep_max_h > 0.0 {
                    Some(rapier2d::control::CharacterAutostep {
                        max_height: rapier2d::control::CharacterLength::Absolute(autostep_max_h),
                        min_width: rapier2d::control::CharacterLength::Absolute(autostep_min_w),
                        include_dynamic_bodies: false,
                    })
                } else {
                    None
                },
                max_slope_climb_angle: core::f32::consts::FRAC_PI_4,
                min_slope_slide_angle: core::f32::consts::FRAC_PI_4,
                snap_to_ground: if snap_to_ground_m > 0.0 {
                    Some(rapier2d::control::CharacterLength::Absolute(
                        snap_to_ground_m,
                    ))
                } else {
                    None
                },
                normal_nudge_factor: 1.0e-4,
            };
            let shape = Capsule::new_y(half_height.max(1.0e-4), radius.max(1.0e-4));
            let sc = sanitize_vec3(center_pos, [0.0; 3]);
            let sd = sanitize_vec3(desired_translation, [0.0; 3]);
            let pose = Pose::from_translation(Vector::new(sc[0], sc[1]));
            let eff = controller.move_shape(
                dt.max(1.0e-6),
                &qp,
                &shape,
                &pose,
                Vector::new(sd[0], sd[1]),
                |_| {},
            );
            (
                [eff.translation.x, eff.translation.y, 0.0],
                eff.grounded,
                eff.is_sliding_down_slope,
            )
        }

        fn estimated_heap_bytes(&self) -> u32 {
            let bodies_b = self.bodies.len().saturating_mul(384);
            let cols_b = self.colliders.len().saturating_mul(320);
            let static_b = self.static_scene.shape_count().saturating_mul(192);
            let aux_b = self.pool_handles.capacity().saturating_mul(16)
                + self.pre_step_awake.capacity().saturating_mul(8)
                + self.just_slept.capacity().saturating_mul(4)
                + self.body_to_char.capacity()
                + self.chars.capacity().saturating_mul(96)
                + self.joint_slots.capacity().saturating_mul(32);
            (bodies_b + cols_b + static_b + aux_b) as u32
        }

        fn hash_awake_bodies(&self, mix_u32: &mut dyn FnMut(u32)) {
            #[inline]
            fn f_bits(v: f32) -> u32 {
                if v == 0.0 {
                    0
                } else {
                    v.to_bits()
                }
            }
            #[inline]
            fn avalanche64(mut x: u64) -> u64 {
                x = x.wrapping_add(0x9E37_79B9_7F4A_7C15);
                x = (x ^ (x >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
                x = (x ^ (x >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
                x ^ (x >> 31)
            }
            #[inline]
            fn accum_body(
                sum1: &mut u64,
                sum2: &mut u64,
                xor_acc: &mut u64,
                count: &mut u32,
                eid: u32,
                words: [u32; 9],
            ) {
                let mut d = 0xCBF2_9CE4_8422_2325u64 ^ (eid as u64);
                d = d.wrapping_mul(0x0100_0000_01B3);
                for w in words {
                    d ^= w as u64;
                    d = d.wrapping_mul(0x0100_0000_01B3);
                }
                let h1 = avalanche64(d);
                let h2 = avalanche64(d ^ 0x517C_C1B7_2722_0A95);
                *sum1 = sum1.wrapping_add(h1);
                *sum2 = sum2.wrapping_add(h2);
                *xor_acc ^= h1 ^ h2.rotate_left(17);
                *count = count.wrapping_add(1);
            }
            let mut sum1 = 0u64;
            let mut sum2 = 0u64;
            let mut xor_acc = 0u64;
            let mut count = 0u32;
            if self.has_stepped {
                for handle in self.islands.active_bodies() {
                    if let Some(rb) = self.bodies.get(handle) {
                        if !rb.is_enabled() || rb.is_fixed() {
                            continue;
                        }
                        let eid = rb.user_data as u32;
                        if eid == GAME_NONE_ENTITY {
                            continue;
                        }
                        let t = rb.translation();
                        let q = rot2_to_quat(rb.rotation());
                        let lv = rb.linvel();
                        let av = rb.angvel();
                        accum_body(
                            &mut sum1,
                            &mut sum2,
                            &mut xor_acc,
                            &mut count,
                            eid,
                            [
                                f_bits(t.x),
                                f_bits(t.y),
                                f_bits(q[2]),
                                f_bits(q[3]),
                                f_bits(lv.x),
                                f_bits(lv.y),
                                f_bits(av),
                                0,
                                0,
                            ],
                        );
                    }
                }
            } else {
                for (_, rb) in self.bodies.iter() {
                    if !rb.is_enabled() || rb.is_fixed() || rb.is_sleeping() {
                        continue;
                    }
                    let eid = rb.user_data as u32;
                    if eid == GAME_NONE_ENTITY {
                        continue;
                    }
                    let t = rb.translation();
                    let q = rot2_to_quat(rb.rotation());
                    let lv = rb.linvel();
                    let av = rb.angvel();
                    accum_body(
                        &mut sum1,
                        &mut sum2,
                        &mut xor_acc,
                        &mut count,
                        eid,
                        [
                            f_bits(t.x),
                            f_bits(t.y),
                            f_bits(q[2]),
                            f_bits(q[3]),
                            f_bits(lv.x),
                            f_bits(lv.y),
                            f_bits(av),
                            0,
                            0,
                        ],
                    );
                }
            }
            mix_u32(count);
            mix_u32(sum1 as u32);
            mix_u32((sum1 >> 32) as u32);
            mix_u32(sum2 as u32);
            mix_u32((sum2 >> 32) as u32);
            mix_u32(xor_acc as u32);
            mix_u32((xor_acc >> 32) as u32);
        }
    }
}

#[cfg(feature = "dim3")]
pub type DefaultPhysicsBackend = backend_3d::Rapier3DBackend;

#[cfg(all(feature = "dim2", not(feature = "dim3")))]
pub type DefaultPhysicsBackend = backend_2d::Rapier2DBackend;
