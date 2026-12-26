//! Monomorphized `PhysicsBackend` Trait, Static Scene PLOC `Bvh` Occluders,
//! and Tier-A `rapier3d 0.36.1` / `rapier2d 0.36.1` Solver Integration.
//!
//! Enforces the 2-Tier Simulation Budget:
//! - `10,000` registered Rapier dynamic rigid bodies (`64` pooled player projectiles +
//!   `1,936` active awake dynamic bodies + `8,000` island-sleeping destructible stack bodies).
//! - O(N_awake) synchronization via `IslandManager::active_bodies()` (`<= 2,200` awake bodies),
//!   including final settled pose & zeroed motion-pad sync on awake->sleeping transitions.
//! - Dedicated PLOC `parry::partitioning::Bvh` over the `24` static architectural slabs for
//!   sub-50-microsecond 200-ray/tick 5-ray cross-aperture acoustic occlusion probes.

use crate::aosoa::AoSoAWorld;

/// Total Tier-A dynamic rigid bodies registered in Rapier (`10,000`).
pub const TIER_A_RIGID_BODY_COUNT: u32 = 10_000;
/// Pre-allocated recyclable player projectile rigid bodies (`0..64`, zero runtime heap alloc).
pub const PROJECTILE_POOL_COUNT: u32 = 64;
/// Initially awake dynamic rigid bodies (`64..2,000` = `1,936` bodies; total awake `<= 2,000`).
pub const INITIAL_AWAKE_DYNAMIC_COUNT: u32 = 1_936;
/// Initially sleeping dynamic rigid bodies (`2,000..10,000` = `8,000` bodies, wake on impact).
pub const INITIAL_SLEEPING_DYNAMIC_COUNT: u32 =
    TIER_A_RIGID_BODY_COUNT - PROJECTILE_POOL_COUNT - INITIAL_AWAKE_DYNAMIC_COUNT;

/// Static architectural slabs matching `@3engine/renderer-webgpu` `StaticArchitectureBuilder`:
/// 1 floor (`400m x 2m x 400m`) + 16 radial acoustic pillars (`r=22m` & `r=46m`) +
/// 7 acoustic occlusion chamber slabs (`cx=30, cz=-30` with `+Z` doorway portal) = 24 slabs.
pub const STATIC_SCENE_BOX_COUNT: usize = 24;

// Static architecture material tags in `StaticBoxColliderDesc::meta[0]`.
pub const STATIC_MAT_FLOOR: f32 = 0.0;
pub const STATIC_MAT_PILLAR: f32 = 1.0;
pub const STATIC_MAT_OCCLUSION_WALL: f32 = 2.0;

/// Exact 32-byte (`8 * f32`) exported static architecture box descriptor layout-compatible
/// with `@3engine/renderer-webgpu` `StaticArchitectureBuilder.buildFromWasmBoxes(mem, ptr, 24, 8)`:
/// `[cx, cy, cz, hx, hy, hz, material_tag, acoustic_absorption]`.
#[repr(C, align(16))]
#[derive(Copy, Clone, Debug, PartialEq)]
pub struct StaticBoxColliderDesc {
    /// Offset `0..12`: `[center_x, center_y, center_z]`
    pub center: [f32; 3],
    /// Offset `12..24`: `[half_x, half_y, half_z]`
    pub half_extents: [f32; 3],
    /// Offset `24..32`: `[material_tag_f32, acoustic_absorption_0_to_1]`
    pub meta: [f32; 2],
}

const _: () = assert!(core::mem::size_of::<StaticBoxColliderDesc>() == 32);
const _: () = assert!(core::mem::align_of::<StaticBoxColliderDesc>() == 16);

impl StaticBoxColliderDesc {
    /// Strictly all-zero bit pattern so static `STATIC_BOXES` resides in `.bss` (`SHT_NOBITS`).
    #[inline]
    pub const fn zeroed() -> Self {
        Self {
            center: [0.0; 3],
            half_extents: [0.0; 3],
            meta: [0.0; 2],
        }
    }
}

/// Builds the canonical 24 static architectural boxes matching `createDefaultStressArenaSpecs()`
/// in `@3engine/renderer-webgpu` to the exact millimeter:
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
        out[1 + k] = StaticBoxColliderDesc {
            center: [angle.cos() * 22.0, 4.0, angle.sin() * 22.0],
            half_extents: [1.1, 4.0, 1.1],
            meta: [STATIC_MAT_PILLAR, 0.72],
        };
    }

    // 9..17: Outer ring of 8 monolithic pillars at radius 46.0m
    for k in 0..8 {
        let angle = ((k as f32) + 0.5) * (core::f32::consts::TAU / 8.0);
        out[9 + k] = StaticBoxColliderDesc {
            center: [angle.cos() * 46.0, 6.0, angle.sin() * 46.0],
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
#[derive(Copy, Clone, Debug)]
pub struct AcousticRayHit {
    pub toi: f32,
    pub absorption: f32,
    pub is_enclosure_wall: bool,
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

    /// Total dynamic rigid bodies currently registered (`10,000`).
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
    use parry3d::bounding_volume::Aabb;
    use parry3d::partitioning::{Bvh, BvhBuildStrategy};
    use parry3d::query::Ray;
    use rapier3d::prelude::*;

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

        projectile_handles: [RigidBodyHandle; PROJECTILE_POOL_COUNT as usize],
        projectile_cursor: usize,
        total_dynamic: u32,
        has_stepped: bool,
        /// Reusable pre-allocated scratch buffer capturing pre-step awake body handles
        /// so bodies transitioning awake -> sleeping still sync their final settled pose (0 allocs/tick).
        pre_step_awake: Vec<RigidBodyHandle>,

        // Dedicated L1-resident PLOC BVH over static architectural occluders
        acoustic_bvh: Bvh,
        static_min_max: [([f32; 3], [f32; 3], f32, bool); STATIC_SCENE_BOX_COUNT],
    }

    impl Rapier3DBackend {
        pub fn new() -> Self {
            let integration_parameters = IntegrationParameters {
                dt: 1.0 / 60.0,
                num_solver_iterations: 4,
                ..Default::default()
            };

            let cap = (TIER_A_RIGID_BODY_COUNT as usize) + STATIC_SCENE_BOX_COUNT + 32;
            Self {
                gravity: Vector::new(0.0, -9.81, 0.0),
                integration_parameters,
                physics_pipeline: PhysicsPipeline::new(),
                islands: IslandManager::new(),
                broad_phase: BroadPhaseBvh::new(),
                narrow_phase: NarrowPhase::new(),
                bodies: RigidBodySet::with_capacity(cap),
                colliders: ColliderSet::with_capacity(cap),
                impulse_joints: ImpulseJointSet::new(),
                multibody_joints: MultibodyJointSet::new(),
                soft_bodies: SoftBodySet::new(),
                ccd_solver: CCDSolver::new(),
                projectile_handles: [RigidBodyHandle::invalid(); PROJECTILE_POOL_COUNT as usize],
                projectile_cursor: 0,
                total_dynamic: 0,
                has_stepped: false,
                pre_step_awake: Vec::with_capacity(TIER_A_RIGID_BODY_COUNT as usize),
                acoustic_bvh: Bvh::new(),
                static_min_max: [([0.0; 3], [0.0; 3], 0.5, false); STATIC_SCENE_BOX_COUNT],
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
            let cap = (TIER_A_RIGID_BODY_COUNT as usize) + STATIC_SCENE_BOX_COUNT + 32;
            self.islands = IslandManager::new();
            self.broad_phase = BroadPhaseBvh::new();
            self.narrow_phase = NarrowPhase::new();
            self.bodies = RigidBodySet::with_capacity(cap);
            self.colliders = ColliderSet::with_capacity(cap);
            self.impulse_joints = ImpulseJointSet::new();
            self.multibody_joints = MultibodyJointSet::new();
            self.soft_bodies = SoftBodySet::new();
            self.ccd_solver = CCDSolver::new();
            self.projectile_cursor = 0;
            self.has_stepped = false;
            self.pre_step_awake.clear();

            // 1. Insert Static Architectural Colliders + Build PLOC Acoustic BVH
            let fixed_root = self.bodies.insert(RigidBodyBuilder::fixed().build());
            let mut aabbs = Vec::with_capacity(STATIC_SCENE_BOX_COUNT);

            for (i, sb) in static_boxes.iter().enumerate() {
                let c = sb.center;
                let h = sb.half_extents;
                let col = ColliderBuilder::cuboid(h[0], h[1], h[2])
                    .translation(Vector::new(c[0], c[1], c[2]))
                    .friction(0.75)
                    .restitution(0.20)
                    .build();
                self.colliders
                    .insert_with_parent(col, fixed_root, &mut self.bodies);

                let min = [c[0] - h[0], c[1] - h[1], c[2] - h[2]];
                let max = [c[0] + h[0], c[1] + h[1], c[2] + h[2]];
                let is_wall = (sb.meta[0] - STATIC_MAT_OCCLUSION_WALL).abs() < 0.1;
                self.static_min_max[i] = (min, max, sb.meta[1], is_wall);
                aabbs.push(Aabb::new(
                    Vector::new(min[0], min[1], min[2]),
                    Vector::new(max[0], max[1], max[2]),
                ));
            }
            self.acoustic_bvh = Bvh::from_leaves(BvhBuildStrategy::Ploc, &aabbs);

            // Shared geometry Arcs (allocated ONCE for all 10,000 rigid bodies!)
            let proj_shape = SharedShape::ball(0.30);
            let ball_shape = SharedShape::ball(0.45);
            let box_shape = SharedShape::cuboid(0.42, 0.42, 0.42);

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
                aosoa.mask_tier_a_physics.insert(p_idx);
            }

            // 2B. Entities 64..2,000: `1,936` Active Awake Dynamic Bodies (`<= 2,200` awake budget!)
            // Distributed across a broad 44x44 grid (`2.8m` spacing) so bodies drop, bounce, and
            // tumble actively without collapsing into one degenerate 1,936-body hyper-pile!
            let awake_start = PROJECTILE_POOL_COUNT;
            let awake_end = PROJECTILE_POOL_COUNT + INITIAL_AWAKE_DYNAMIC_COUNT;
            for entity_id in awake_start..awake_end {
                let local = entity_id - awake_start;
                let gx = (local % 44) as f32 - 21.5;
                let gz = (local / 44) as f32 - 21.5;
                let jitter = ((local.wrapping_mul(2_654_435_761)) & 0xFF) as f32 * (1.0 / 255.0);
                let px = gx * 2.6 + (jitter - 0.5) * 0.4;
                let pz = gz * 2.6 + (0.5 - jitter) * 0.4;
                // Avoid spawning inside the occlusion chamber `[22..38, -38..-22]`
                let pz_safe = if px > 22.0 && px < 38.0 && pz > -38.0 && pz < -22.0 {
                    pz + 18.0
                } else {
                    pz
                };
                let py = 1.6 + ((local % 6) as f32) * 1.15;

                let is_sphere = (local & 1) == 0;
                let bucket_id = (local & 3) as u8; // Buckets 0..4

                let rb = RigidBodyBuilder::dynamic()
                    .translation(Vector::new(px, py, pz_safe))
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
                    [px, py, pz_safe],
                    [0.0, 0.0, 0.0, 1.0],
                    0.85,
                    bound_r,
                    [0.0; 3],
                    0.0,
                    bucket_id,
                    true,
                );
                aosoa.mask_tier_a_physics.insert(entity_id);
            }

            // 2C. Entities 2,000..10,000: `8,000` Island-Sleeping Destructible Target Bodies
            // Suspended in 3D destructible target formations (`y = 2.5..18.5`, clear of the giant
            // 400m floor AABB so BroadPhaseBvh/NarrowPhase does not pre-allocate 8,000 floor
            // contact manifolds at boot!). Woken dynamically on projectile/body collision, at
            // which point gravity immediately drops the woken target cluster onto the arena floor!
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

                let bucket_id = 4 + ((local & 3) as u8); // Buckets 4..8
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
                aosoa.mask_tier_a_physics.insert(entity_id);
            }

            self.total_dynamic = TIER_A_RIGID_BODY_COUNT;
        }

        fn step_and_sync_awake(&mut self, dt: f32, aosoa: &mut AoSoAWorld) {
            self.integration_parameters.dt = dt;

            // 1. Capture pre-step awake body handles & snapshot `curr -> prev` (`<= 2,200`, 0 allocs)
            self.pre_step_awake.clear();
            self.pre_step_awake.extend(self.islands.active_bodies());
            for &handle in &self.pre_step_awake {
                if let Some(rb) = self.bodies.get(handle) {
                    let entity_id = rb.user_data as u32;
                    aosoa.snapshot_curr_to_prev_single(entity_id);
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
                &(),
            );
            self.has_stepped = true;

            // 3. Pull solved poses for all post-step awake bodies (`O(N_awake)`)
            for handle in self.islands.active_bodies() {
                if let Some(rb) = self.bodies.get(handle) {
                    let entity_id = rb.user_data as u32;
                    let t = rb.translation();
                    let r = rb.rotation().to_array(); // `[x, y, z, w]`
                    let lv = rb.linvel();
                    let speed_pad = (lv.length() * dt).min(2.5);
                    aosoa.write_awake_pose(entity_id, [t.x, t.y, t.z], r, speed_pad);
                }
            }

            // 4. Sync final settled pose & zero `speed_pad` for bodies that transitioned awake -> sleeping
            // during this step (they left `islands.active_bodies()` before step 3).
            for &handle in &self.pre_step_awake {
                if let Some(rb) = self.bodies.get(handle) {
                    if rb.is_sleeping() {
                        let entity_id = rb.user_data as u32;
                        let t = rb.translation();
                        let r = rb.rotation().to_array();
                        aosoa.write_awake_pose(entity_id, [t.x, t.y, t.z], r, 0.0);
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

            if let Some(rb) = self.bodies.get_mut(handle) {
                rb.set_translation(Vector::new(origin[0], origin[1], origin[2]), true);
                rb.set_linvel(Vector::new(velocity[0], velocity[1], velocity[2]), true);
                rb.set_angvel(Vector::ZERO, true);
                rb.wake_up(true);
            }
            aosoa.teleport_entity(entity_id, origin, [0.0, 0.0, 0.0, 1.0], true);
            entity_id
        }

        #[inline]
        fn cast_acoustic_ray(
            &self,
            origin: [f32; 3],
            dir_norm: [f32; 3],
            max_dist: f32,
        ) -> Option<AcousticRayHit> {
            if max_dist <= 1.0e-4 {
                return None;
            }
            let ray = Ray::new(
                Vector::new(origin[0], origin[1], origin[2]),
                Vector::new(dir_norm[0], dir_norm[1], dir_norm[2]),
            );

            let (leaf_idx, toi) = self
                .acoustic_bvh
                .cast_ray(&ray, max_dist, |leaf_id, best| {
                    let (min, max, _, _) = self.static_min_max[leaf_id as usize];
                    ray_intersect_aabb_3d(origin, dir_norm, min, max, best)
                })?;

            let (_, _, absorption, is_enclosure_wall) = self.static_min_max[leaf_idx as usize];
            Some(AcousticRayHit {
                toi,
                absorption,
                is_enclosure_wall,
            })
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
#[cfg(feature = "dim2")]
pub mod backend_2d {
    use super::*;
    use rapier2d::prelude::*;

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
        projectile_handles: [RigidBodyHandle; PROJECTILE_POOL_COUNT as usize],
        projectile_cursor: usize,
        total_dynamic: u32,
        has_stepped: bool,
        pre_step_awake: Vec<RigidBodyHandle>,
        static_min_max_3d: [([f32; 3], [f32; 3], f32, bool); STATIC_SCENE_BOX_COUNT],
    }

    impl Rapier2DBackend {
        pub fn new() -> Self {
            let integration_parameters = IntegrationParameters {
                dt: 1.0 / 60.0,
                num_solver_iterations: 4,
                ..Default::default()
            };
            let cap = (TIER_A_RIGID_BODY_COUNT as usize) + STATIC_SCENE_BOX_COUNT + 32;
            Self {
                gravity: Vector::new(0.0, -9.81),
                integration_parameters,
                physics_pipeline: PhysicsPipeline::new(),
                islands: IslandManager::new(),
                broad_phase: BroadPhaseBvh::new(),
                narrow_phase: NarrowPhase::new(),
                bodies: RigidBodySet::with_capacity(cap),
                colliders: ColliderSet::with_capacity(cap),
                impulse_joints: ImpulseJointSet::new(),
                multibody_joints: MultibodyJointSet::new(),
                soft_bodies: SoftBodySet::new(),
                ccd_solver: CCDSolver::new(),
                projectile_handles: [RigidBodyHandle::invalid(); PROJECTILE_POOL_COUNT as usize],
                projectile_cursor: 0,
                total_dynamic: 0,
                has_stepped: false,
                pre_step_awake: Vec::with_capacity(TIER_A_RIGID_BODY_COUNT as usize),
                static_min_max_3d: [([0.0; 3], [0.0; 3], 0.5, false); STATIC_SCENE_BOX_COUNT],
            }
        }
    }

    impl Default for Rapier2DBackend {
        fn default() -> Self {
            Self::new()
        }
    }

    #[inline(always)]
    fn rot2_to_quat(rot: &Rotation) -> [f32; 4] {
        // Exact trig-free half-angle conversion from unit complex `(re=cos a, im=sin a)`
        if rot.re >= -0.999_999 {
            let w = (0.5 * (1.0 + rot.re)).max(0.0).sqrt();
            let z = if w > 1.0e-6 { rot.im / (2.0 * w) } else { 0.0 };
            [0.0, 0.0, z, w]
        } else {
            [0.0, 0.0, 1.0, 0.0]
        }
    }

    impl PhysicsBackend for Rapier2DBackend {
        fn init_stress_world(
            &mut self,
            static_boxes: &[StaticBoxColliderDesc; STATIC_SCENE_BOX_COUNT],
            aosoa: &mut AoSoAWorld,
        ) {
            let cap = (TIER_A_RIGID_BODY_COUNT as usize) + STATIC_SCENE_BOX_COUNT + 32;
            self.islands = IslandManager::new();
            self.broad_phase = BroadPhaseBvh::new();
            self.narrow_phase = NarrowPhase::new();
            self.bodies = RigidBodySet::with_capacity(cap);
            self.colliders = ColliderSet::with_capacity(cap);
            self.impulse_joints = ImpulseJointSet::new();
            self.multibody_joints = MultibodyJointSet::new();
            self.soft_bodies = SoftBodySet::new();
            self.ccd_solver = CCDSolver::new();
            self.projectile_cursor = 0;
            self.has_stepped = false;
            self.pre_step_awake.clear();

            let fixed_root = self.bodies.insert(RigidBodyBuilder::fixed().build());
            for (i, sb) in static_boxes.iter().enumerate() {
                let c = sb.center;
                let h = sb.half_extents;
                let min = [c[0] - h[0], c[1] - h[1], c[2] - h[2]];
                let max = [c[0] + h[0], c[1] + h[1], c[2] + h[2]];
                let is_wall = (sb.meta[0] - STATIC_MAT_OCCLUSION_WALL).abs() < 0.1;
                self.static_min_max_3d[i] = (min, max, sb.meta[1], is_wall);
            }
            // 2D ground collider (`Z = 0` plane)
            let floor_col = ColliderBuilder::cuboid(120.0, 1.0)
                .translation(Vector::new(0.0, -1.0))
                .build();
            self.colliders
                .insert_with_parent(floor_col, fixed_root, &mut self.bodies);

            let ball_shape = SharedShape::ball(0.40);
            let box_shape = SharedShape::cuboid(0.40, 0.40);

            for p_idx in 0..PROJECTILE_POOL_COUNT {
                let px = -100.0 + (p_idx as f32) * 2.0;
                let rb = RigidBodyBuilder::dynamic()
                    .translation(Vector::new(px, -50.0))
                    .ccd_enabled(true)
                    .sleeping(true)
                    .user_data(p_idx as u128)
                    .build();
                let h = self.bodies.insert(rb);
                self.colliders.insert_with_parent(
                    ColliderBuilder::new(ball_shape.clone()).build(),
                    h,
                    &mut self.bodies,
                );
                self.projectile_handles[p_idx as usize] = h;
                aosoa.spawn_entity_at(
                    p_idx,
                    [px, -50.0, 0.0],
                    [0.0, 0.0, 0.0, 1.0],
                    0.35,
                    0.45,
                    [0.0; 3],
                    0.0,
                    31,
                    false,
                );
                aosoa.mask_tier_a_physics.insert(p_idx);
            }

            let awake_end = PROJECTILE_POOL_COUNT + INITIAL_AWAKE_DYNAMIC_COUNT;
            for entity_id in PROJECTILE_POOL_COUNT..TIER_A_RIGID_BODY_COUNT {
                let sleeping = entity_id >= awake_end;
                let local = entity_id;
                let px = ((local % 100) as f32 - 49.5) * 2.0;
                let py = if sleeping {
                    0.40
                } else {
                    2.0 + ((local / 100) as f32) * 1.2
                };
                let rb = RigidBodyBuilder::dynamic()
                    .translation(Vector::new(px, py))
                    .sleeping(sleeping)
                    .user_data(entity_id as u128)
                    .build();
                let h = self.bodies.insert(rb);
                self.colliders.insert_with_parent(
                    ColliderBuilder::new(box_shape.clone()).build(),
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
                    (entity_id & 7) as u8,
                    true,
                );
                aosoa.mask_tier_a_physics.insert(entity_id);
            }

            self.total_dynamic = TIER_A_RIGID_BODY_COUNT;
        }

        fn step_and_sync_awake(&mut self, dt: f32, aosoa: &mut AoSoAWorld) {
            self.integration_parameters.dt = dt;
            self.pre_step_awake.clear();
            self.pre_step_awake.extend(self.islands.active_bodies());
            for &handle in &self.pre_step_awake {
                if let Some(rb) = self.bodies.get(handle) {
                    aosoa.snapshot_curr_to_prev_single(rb.user_data as u32);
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
                &(),
            );
            self.has_stepped = true;
            for handle in self.islands.active_bodies() {
                if let Some(rb) = self.bodies.get(handle) {
                    let entity_id = rb.user_data as u32;
                    let t = rb.translation();
                    let q = rot2_to_quat(rb.rotation());
                    let speed_pad = (rb.linvel().length() * dt).min(2.5);
                    aosoa.write_awake_pose(entity_id, [t.x, t.y, 0.0], q, speed_pad);
                }
            }
            for &handle in &self.pre_step_awake {
                if let Some(rb) = self.bodies.get(handle) {
                    if rb.is_sleeping() {
                        let entity_id = rb.user_data as u32;
                        let t = rb.translation();
                        let q = rot2_to_quat(rb.rotation());
                        aosoa.write_awake_pose(entity_id, [t.x, t.y, 0.0], q, 0.0);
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
            if let Some(rb) = self.bodies.get_mut(handle) {
                rb.set_translation(Vector::new(origin[0], origin[1]), true);
                rb.set_linvel(Vector::new(velocity[0], velocity[1]), true);
                rb.set_angvel(0.0, true);
                rb.wake_up(true);
            }
            aosoa.teleport_entity(
                entity_id,
                [origin[0], origin[1], 0.0],
                [0.0, 0.0, 0.0, 1.0],
                true,
            );
            entity_id
        }

        fn cast_acoustic_ray(
            &self,
            origin: [f32; 3],
            dir_norm: [f32; 3],
            max_dist: f32,
        ) -> Option<AcousticRayHit> {
            if max_dist <= 1.0e-4 {
                return None;
            }
            let mut best_toi = max_dist;
            let mut hit: Option<AcousticRayHit> = None;
            for &(min, max, absorption, is_wall) in &self.static_min_max_3d {
                if let Some(toi) = ray_intersect_aabb_3d(origin, dir_norm, min, max, best_toi) {
                    best_toi = toi;
                    hit = Some(AcousticRayHit {
                        toi,
                        absorption,
                        is_enclosure_wall: is_wall,
                    });
                }
            }
            hit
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
