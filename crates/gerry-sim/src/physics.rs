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

use crate::aosoa::AoSoAWorld;
use crate::static_scene::StaticScene;
pub use gerry_abi::{
    DynamicShapeSpec, StaticBoxColliderDesc, DYNAMIC_SHAPE_BOX, DYNAMIC_SHAPE_CAPSULE,
    DYNAMIC_SHAPE_CYLINDER, DYNAMIC_SHAPE_SPHERE, GAME_EVENT_CAPACITY, GAME_MAX_DYNAMIC_SHAPES,
    GAME_NONE_ENTITY, GCOL_SHAPE_FLAG_PHYS, GCOL_SHAPE_FLAG_SENSOR, GCOL_SHAPE_FLAG_TOGGLEABLE,
    STATIC_MAT_FLOOR, STATIC_MAT_OCCLUSION_WALL, STATIC_MAT_PILLAR, STATIC_SCENE_BOX_COUNT,
};
use std::sync::atomic::{AtomicU32, Ordering};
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
struct CollisionEventQueue {
    ring: Mutex<Vec<PhysicsCollisionEvent>>,
    dropped: AtomicU32,
}

impl CollisionEventQueue {
    fn new(capacity: usize) -> Self {
        Self {
            ring: Mutex::new(Vec::with_capacity(capacity)),
            dropped: AtomicU32::new(0),
        }
    }

    #[inline]
    fn clear(&self) {
        if let Ok(mut guard) = self.ring.lock() {
            guard.clear();
        }
        self.dropped.store(0, Ordering::Relaxed);
    }

    #[inline]
    fn push(&self, event: PhysicsCollisionEvent) {
        if let Ok(mut guard) = self.ring.lock() {
            if guard.len() < guard.capacity() {
                guard.push(event);
            } else {
                self.dropped.fetch_add(1, Ordering::Relaxed);
            }
        }
    }

    #[inline]
    fn drain_into(&self, out: &mut Vec<PhysicsCollisionEvent>) -> u32 {
        if let Ok(mut guard) = self.ring.lock() {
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
        }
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
        total_dynamic: u32,
        has_stepped: bool,
        /// Reusable pre-allocated scratch buffer capturing pre-step awake body handles
        /// so bodies transitioning awake -> sleeping still sync their final settled pose (0 allocs/tick).
        pre_step_awake: Vec<RigidBodyHandle>,
        /// Bodies that transitioned `awake -> sleeping` on the previous tick; drained at the start
        /// of the next tick to pin `prev = curr`, eliminating permanent 60 Hz sleep jitter!
        just_slept: Vec<u32>,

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
                total_dynamic: 0,
                has_stepped: false,
                pre_step_awake: Vec::new(),
                just_slept: Vec::new(),
                static_scene: StaticScene::empty(),
            }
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
                });
            } else {
                self.dynamic_shapes.reserve(count);
                for s in &shapes[..count] {
                    self.dynamic_shapes.push(build_dynamic_shape_3d(s));
                }
            }

            self.pool_handles.clear();
            self.pool_handles.reserve(cap);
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
            if let Some(col) = self.colliders.get_mut(col_h) {
                col.set_shape(entry.shape.clone());
                col.set_density(entry.density);
                col.set_friction(entry.friction);
                col.set_restitution(entry.restitution);
                col.set_active_events(if collision_events {
                    ActiveEvents::COLLISION_EVENTS
                } else {
                    ActiveEvents::empty()
                });
                col.set_enabled(true);
            }

            let safe_p = sanitize_vec3(pos, [0.0, 2.0, 0.0]);
            let safe_q = sanitize_quat(quat);
            if let Some(rb) = self.bodies.get_mut(rb_h) {
                rb.user_data = entity_idx as u128;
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
                if sleeping {
                    rb.sleep();
                } else {
                    rb.wake_up(true);
                }
            }
            true
        }

        fn deactivate_pooled_body(&mut self, entity_id: u32) -> bool {
            let Some(&(rb_h, col_h)) = self.pool_handles.get(entity_id as usize) else {
                return false;
            };
            if let Some(col) = self.colliders.get_mut(col_h) {
                col.set_active_events(ActiveEvents::empty());
                col.set_enabled(false);
            }
            if let Some(rb) = self.bodies.get_mut(rb_h) {
                rb.user_data = GAME_NONE_ENTITY as u128;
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
        }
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
        total_dynamic: u32,
        has_stepped: bool,
        pre_step_awake: Vec<RigidBodyHandle>,
        just_slept: Vec<u32>,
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
                total_dynamic: 0,
                has_stepped: false,
                pre_step_awake: Vec::new(),
                just_slept: Vec::new(),
                static_scene: StaticScene::empty(),
            }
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
                });
            } else {
                self.dynamic_shapes.reserve(count);
                for s in &shapes[..count] {
                    self.dynamic_shapes.push(build_dynamic_shape_2d(s));
                }
            }

            self.pool_handles.clear();
            self.pool_handles.reserve(cap);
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
            if let Some(col) = self.colliders.get_mut(col_h) {
                col.set_shape(entry.shape.clone());
                col.set_density(entry.density);
                col.set_friction(entry.friction);
                col.set_restitution(entry.restitution);
                col.set_active_events(if collision_events {
                    ActiveEvents::COLLISION_EVENTS
                } else {
                    ActiveEvents::empty()
                });
                col.set_enabled(true);
            }

            let safe_p = sanitize_vec3(pos, [0.0, 2.0, 0.0]);
            let angle = quat_to_rot2_angle(quat);
            if let Some(rb) = self.bodies.get_mut(rb_h) {
                rb.user_data = entity_idx as u128;
                rb.set_enabled(true);
                rb.set_translation(Vector::new(safe_p[0], safe_p[1]), !sleeping);
                rb.set_rotation(Rotation::from_angle(angle), !sleeping);
                rb.set_linvel(Vector::ZERO, false);
                rb.set_angvel(0.0, false);
                rb.reset_forces(false);
                rb.reset_torques(false);
                if sleeping {
                    rb.sleep();
                } else {
                    rb.wake_up(true);
                }
            }
            true
        }

        fn deactivate_pooled_body(&mut self, entity_id: u32) -> bool {
            let Some(&(rb_h, col_h)) = self.pool_handles.get(entity_id as usize) else {
                return false;
            };
            if let Some(col) = self.colliders.get_mut(col_h) {
                col.set_active_events(ActiveEvents::empty());
                col.set_enabled(false);
            }
            if let Some(rb) = self.bodies.get_mut(rb_h) {
                rb.user_data = GAME_NONE_ENTITY as u128;
                rb.set_linvel(Vector::ZERO, false);
                rb.set_angvel(0.0, false);
                rb.reset_forces(false);
                rb.reset_torques(false);
                rb.set_translation(Vector::new(0.0, -500.0 - (entity_id as f32) * 2.0), false);
                rb.sleep();
                rb.set_enabled(false);
            }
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
    }
}

#[cfg(feature = "dim3")]
pub type DefaultPhysicsBackend = backend_3d::Rapier3DBackend;

#[cfg(all(feature = "dim2", not(feature = "dim3")))]
pub type DefaultPhysicsBackend = backend_2d::Rapier2DBackend;
