//! Glenn Fiedler 60 Hz Fixed-Timestep Accumulator, 120Hz+ Latch-Preserving Player Camera
//! Controller, and 50,000-Entity Hybrid 2-Tier Stress World Orchestrator.
//!
//! Ref: Glenn Fiedler, *Fix Your Timestep! ("Free the physics" & "The final touch")*.

use crate::acoustics::AcousticScheduler;
use crate::aosoa::AoSoAWorld;
use crate::arena::FrameBumpArena;
use crate::nav::{NavCmdQueue, NavWorld};
use crate::physics::{det_cos_sin, PhysicsBackend, TIER_A_RIGID_BODY_COUNT};
use crate::simd_kernels::{
    cull_and_compact_visible_instances, step_tier_b_entities_simd, step_tier_b_nav_entities_simd,
    FrustumPlanes, MAX_CAMERA_ASPECT, MAX_CAMERA_FOV_Y_RAD, MIN_CAMERA_ASPECT, MIN_CAMERA_FAR_SPAN,
    MIN_CAMERA_FOV_Y_RAD, MIN_CAMERA_NEAR,
};
use crate::static_scene::StaticScene;
use gerry_abi::{
    AudioCommandPacket, InputFrameState, RenderBucketDescriptor, RenderFrameHeader,
    RenderInstanceRecord, StaticBoxColliderDesc, ACTION_CROUCH, ACTION_JUMP, ACTION_MOVE_BACKWARD,
    ACTION_MOVE_FORWARD, ACTION_MOVE_LEFT, ACTION_MOVE_RIGHT, ACTION_PRIMARY_FIRE, ACTION_SPRINT,
    AUDIO_WASM_INBOX_CAPACITY, GAMEPAD_AXIS_LEFT_X, GAMEPAD_AXIS_LEFT_Y,
    GAMEPAD_AXIS_RIGHT_TRIGGER, GAMEPAD_AXIS_RIGHT_X, GAMEPAD_AXIS_RIGHT_Y, RENDER_FRAME_MAGIC,
    RENDER_MAX_BUCKETS, RENDER_MAX_INSTANCES, STATIC_SCENE_BOX_COUNT,
};
use glam::{Quat, Vec3};

/// Exact 50,000 dynamic entities (`10,000` Tier-A Rapier bodies + `40,000` Tier-B SIMD AoSoA).
pub const STRESS_TOTAL_ENTITIES: u32 = 50_000;
/// `32,000` Tier-B orbital/flocking crowd entities (`10,000..42,000`).
pub const TIER_B_CROWD_COUNT: u32 = 32_000;
/// `8,000` Tier-B ballistic bouncing shard entities (`42,000..50,000`).
pub const TIER_B_BALLISTIC_COUNT: u32 = 8_000;

/// Fixed 60 Hz simulation timestep (`16.666_667 ms`).
pub const FIXED_DT_F64: f64 = 1.0 / 60.0;
pub const FIXED_DT_F32: f32 = 1.0 / 60.0;
/// Spiral-of-death frame-time clamp (`0.25 s`, per Fiedler).
pub const MAX_ACCUM_FRAME_TIME_S: f64 = 0.25;
/// Maximum fixed simulation ticks executed per render frame (`3`).
pub const MAX_SIM_STEPS_PER_FRAME: u32 = 3;

/// Validated atomic perspective projection parameters preserved across `sim_init()`.
#[derive(Copy, Clone, Debug, PartialEq)]
pub struct CameraProjection {
    pub fov_y_rad: f32,
    pub aspect_ratio: f32,
    pub near_plane: f32,
    pub far_plane: f32,
}

impl CameraProjection {
    /// Atomically validates all four perspective parameters together before mutating any field.
    /// Accepts finite `far >= near + 10.0` as well as positive infinite far (`f32::INFINITY`).
    #[inline]
    pub fn try_new(
        fov_y_radians: f32,
        aspect_ratio: f32,
        near_plane: f32,
        far_plane: f32,
    ) -> Option<Self> {
        let valid_fov = fov_y_radians.is_finite()
            && (MIN_CAMERA_FOV_Y_RAD..=MAX_CAMERA_FOV_Y_RAD).contains(&fov_y_radians);
        let valid_aspect = aspect_ratio.is_finite()
            && (MIN_CAMERA_ASPECT..=MAX_CAMERA_ASPECT).contains(&aspect_ratio);
        let valid_near = near_plane.is_finite() && near_plane >= MIN_CAMERA_NEAR;
        let valid_far = (far_plane.is_infinite() && far_plane.is_sign_positive())
            || (far_plane.is_finite() && far_plane >= near_plane + MIN_CAMERA_FAR_SPAN);

        if valid_fov && valid_aspect && valid_near && valid_far {
            Some(Self {
                fov_y_rad: fov_y_radians,
                aspect_ratio,
                near_plane,
                far_plane,
            })
        } else {
            None
        }
    }
}

/// First-person / free-fly 120Hz+ camera controller driven by `InputFrameState`.
#[derive(Copy, Clone, Debug)]
pub struct PlayerCameraState {
    pub prev_pos: Vec3,
    pub curr_pos: Vec3,
    pub prev_yaw_rad: f32,
    pub prev_pitch_rad: f32,
    pub yaw_rad: f32,
    pub pitch_rad: f32,
    pub fov_y_rad: f32,
    pub aspect_ratio: f32,
    pub near_plane: f32,
    pub far_plane: f32,
    trigger_was_held: bool,
}

#[inline]
fn wrap_angle_pi(angle: f32) -> f32 {
    if angle > core::f32::consts::PI || angle < -core::f32::consts::PI {
        let mut wrapped = angle.rem_euclid(core::f32::consts::TAU);
        if wrapped > core::f32::consts::PI {
            wrapped -= core::f32::consts::TAU;
        }
        wrapped
    } else {
        angle
    }
}

impl PlayerCameraState {
    pub fn default_arena_view() -> Self {
        // Positioned overlooking the central active arena, pillars, and occlusion chamber
        let start = Vec3::new(0.0, 7.5, 30.0);
        Self {
            prev_pos: start,
            curr_pos: start,
            prev_yaw_rad: 0.0,
            prev_pitch_rad: -0.18,
            yaw_rad: 0.0,
            pitch_rad: -0.18,
            fov_y_rad: 65.0f32.to_radians(),
            aspect_ratio: 16.0 / 9.0,
            near_plane: 0.15,
            far_plane: 320.0,
            trigger_was_held: false,
        }
    }

    #[inline]
    pub fn apply_projection(&mut self, proj: CameraProjection) {
        self.fov_y_rad = proj.fov_y_rad;
        self.aspect_ratio = proj.aspect_ratio;
        self.near_plane = proj.near_plane;
        self.far_plane = proj.far_plane;
    }

    #[inline]
    pub fn orientation(&self) -> Quat {
        Quat::from_rotation_y(self.yaw_rad) * Quat::from_rotation_x(self.pitch_rad)
    }

    /// Interpolates camera orientation smoothly between `prev_{yaw,pitch}` and `curr_{yaw,pitch}`
    /// using shortest-angle yaw wrapping (`[-PI, PI]`), eliminating 60 Hz gamepad stick rotation
    /// judder on 120 Hz / 240 Hz displays while keeping per-frame mouse look zero-latency.
    #[inline]
    pub fn interpolated_orientation(&self, alpha: f32) -> Quat {
        let a = if alpha.is_finite() {
            alpha.clamp(0.0, 1.0)
        } else {
            0.0
        };
        let dyaw = wrap_angle_pi(self.yaw_rad - self.prev_yaw_rad);
        let yaw = wrap_angle_pi(self.prev_yaw_rad + dyaw * a);
        let pitch = self.prev_pitch_rad + (self.pitch_rad - self.prev_pitch_rad) * a;
        Quat::from_rotation_y(yaw) * Quat::from_rotation_x(pitch)
    }

    #[inline]
    pub fn interpolated_pos(&self, alpha: f32) -> Vec3 {
        let a = if alpha.is_finite() {
            alpha.clamp(0.0, 1.0)
        } else {
            0.0
        };
        self.prev_pos.lerp(self.curr_pos, a)
    }

    #[inline]
    fn wrap_yaw_and_clamp_pitch(&mut self) {
        let max_pitch = 88.5f32.to_radians();
        self.yaw_rad = wrap_angle_pi(self.yaw_rad);
        self.prev_yaw_rad = wrap_angle_pi(self.prev_yaw_rad);
        self.pitch_rad = self.pitch_rad.clamp(-max_pitch, max_pitch);
        self.prev_pitch_rad = self.prev_pitch_rad.clamp(-max_pitch, max_pitch);
    }

    /// Applies sub-frame coalesced Q24.8 mouse pixel deltas immediately on EVERY render frame
    /// (120Hz/240Hz) to BOTH `prev` and `curr` orientation endpoints so mouse look remains
    /// zero-latency without interfering with `alpha`-interpolated fixed-tick gamepad stick deltas.
    pub fn apply_mouse_look(&mut self, dx_px: f32, dy_px: f32) {
        const MOUSE_SENS_RAD_PER_PX: f32 = 0.0022;
        let max_pitch = 88.5f32.to_radians();
        let dyaw = if dx_px.is_finite() {
            -dx_px * MOUSE_SENS_RAD_PER_PX
        } else {
            0.0
        };
        let dpitch = if dy_px.is_finite() {
            -dy_px * MOUSE_SENS_RAD_PER_PX
        } else {
            0.0
        };
        self.yaw_rad = wrap_angle_pi(self.yaw_rad + dyaw);
        self.prev_yaw_rad = wrap_angle_pi(self.prev_yaw_rad + dyaw);
        let next_pitch = (self.pitch_rad + dpitch).clamp(-max_pitch, max_pitch);
        let applied_dpitch = next_pitch - self.pitch_rad;
        self.pitch_rad = next_pitch;
        self.prev_pitch_rad = (self.prev_pitch_rad + applied_dpitch).clamp(-max_pitch, max_pitch);
    }

    /// Integrates gamepad right-stick angular look velocity strictly at fixed 60 Hz `dt`,
    /// snapshotting `prev_{yaw,pitch}` before integrating so `interpolated_orientation(alpha)`
    /// smoothly bridges 120 Hz / 240 Hz display frames while keeping `curr` bit-exact deterministic.
    pub fn step_fixed_stick_look(&mut self, rx_axis: f32, ry_axis: f32, dt: f32) {
        const STICK_SENS_RAD_PER_SEC: f32 = 2.6;
        self.prev_yaw_rad = self.yaw_rad;
        self.prev_pitch_rad = self.pitch_rad;
        self.yaw_rad -= rx_axis * STICK_SENS_RAD_PER_SEC * dt;
        self.pitch_rad -= ry_axis * STICK_SENS_RAD_PER_SEC * dt;
        self.wrap_yaw_and_clamp_pitch();
    }

    /// Convenience helper applying both mouse pixel deltas and right-stick look for a given `dt`.
    pub fn apply_render_frame_look(
        &mut self,
        dx_px: f32,
        dy_px: f32,
        rx_axis: f32,
        ry_axis: f32,
        render_dt: f32,
    ) {
        self.apply_mouse_look(dx_px, dy_px);
        self.step_fixed_stick_look(rx_axis, ry_axis, render_dt);
    }

    /// Integrates WASD/ZQSD + Gamepad Left-Stick locomotion at fixed 60 Hz `dt`.
    pub fn step_fixed_locomotion(&mut self, held_mask: u64, lx: f32, ly: f32, dt: f32) {
        self.prev_pos = self.curr_pos;

        let fwd_key = ((held_mask >> ACTION_MOVE_FORWARD) & 1) as f32
            - ((held_mask >> ACTION_MOVE_BACKWARD) & 1) as f32;
        let strafe_key = ((held_mask >> ACTION_MOVE_RIGHT) & 1) as f32
            - ((held_mask >> ACTION_MOVE_LEFT) & 1) as f32;
        let up_key =
            ((held_mask >> ACTION_JUMP) & 1) as f32 - ((held_mask >> ACTION_CROUCH) & 1) as f32;
        let sprinting = ((held_mask >> ACTION_SPRINT) & 1) != 0;

        let move_fwd = (fwd_key - ly).clamp(-1.0, 1.0);
        let move_right = (strafe_key + lx).clamp(-1.0, 1.0);

        let rot = self.orientation();
        let forward = rot * (-Vec3::Z);
        let right = rot * Vec3::X;

        let mut wish = forward * move_fwd + right * move_right + Vec3::Y * up_key;
        let len_sq = wish.length_squared();
        if len_sq > 1.0 {
            wish /= len_sq.sqrt();
        }

        let speed = if sprinting { 26.0 } else { 12.0 };
        self.curr_pos += wish * (speed * dt);
        // Keep player above arena floor `y >= 1.2`
        if self.curr_pos.y < 1.2 {
            self.curr_pos.y = 1.2;
        }
    }
}

/// Top-level monomorphized Simulation Coordinator owning the physics solver, acoustic scheduler,
/// Fiedler timestep accumulator, and player camera state.
pub struct WorldSimulation<B: PhysicsBackend> {
    pub physics: B,
    pub acoustics: AcousticScheduler,
    pub nav: Option<Box<NavWorld>>,
    pub camera: PlayerCameraState,
    pub accumulator_s: f64,
    pub tick_count: u32,
    pub frame_count: u32,
    /// Latched intra-frame button presses preserved across 120Hz/240Hz render frames where `0`
    /// fixed 60 Hz physics ticks run, guaranteeing ZERO dropped sub-frame click taps!
    pending_pressed_latch: u64,
    last_listener_pos: Vec3,
    last_listener_rot: Quat,
}

impl<B: PhysicsBackend> WorldSimulation<B> {
    pub fn new(physics: B) -> Self {
        let camera = PlayerCameraState::default_arena_view();
        Self {
            physics,
            acoustics: AcousticScheduler::new(),
            nav: None,
            last_listener_pos: camera.curr_pos,
            last_listener_rot: camera.orientation(),
            camera,
            accumulator_s: 0.0,
            tick_count: 0,
            frame_count: 0,
            pending_pressed_latch: 0,
        }
    }

    /// Lazily allocates [`NavWorld`] on the heap (zero `.bss` cost in Stress mode) and bakes its grid.
    pub fn ensure_nav(&mut self) -> &mut NavWorld {
        if self.nav.is_none() {
            let mut nav = NavWorld::boxed_new();
            nav.grid.bake_static(self.physics.static_scene_mut());
            self.nav = Some(nav);
        }
        self.nav.as_mut().expect("nav initialized")
    }

    /// Initializes the complete 50,000-entity Hybrid 2-Tier stress world (`10k` Rapier + `40k` AoSoA)
    /// and computes an initial Frame-0 culled render buffer + seed audio packets.
    #[allow(clippy::too_many_arguments)]
    pub fn init_world(
        &mut self,
        static_boxes: &[StaticBoxColliderDesc; STATIC_SCENE_BOX_COUNT],
        pending_projection: Option<CameraProjection>,
        aosoa: &mut AoSoAWorld,
        arena: &mut FrameBumpArena,
        render_header: &mut RenderFrameHeader,
        render_instances: &mut [RenderInstanceRecord; RENDER_MAX_INSTANCES],
        render_buckets: &mut [RenderBucketDescriptor; RENDER_MAX_BUCKETS],
        audio_outbox: &mut [AudioCommandPacket; AUDIO_WASM_INBOX_CAPACITY],
        wasm_memory_pages: u32,
    ) {
        let scene = StaticScene::from_default_boxes(static_boxes);
        self.init_world_with_scene(
            &scene,
            pending_projection,
            None,
            aosoa,
            arena,
            render_header,
            render_instances,
            render_buckets,
            audio_outbox,
            wasm_memory_pages,
        );
    }

    /// Initializes the world from an explicit [`StaticScene`] and optional pending [`NavCmdQueue`],
    /// dropping any prior [`NavWorld`] before allocating fresh solver slabs.
    #[allow(clippy::too_many_arguments)]
    pub fn init_world_with_scene(
        &mut self,
        scene: &StaticScene,
        pending_projection: Option<CameraProjection>,
        nav_queue: Option<&mut NavCmdQueue>,
        aosoa: &mut AoSoAWorld,
        arena: &mut FrameBumpArena,
        render_header: &mut RenderFrameHeader,
        render_instances: &mut [RenderInstanceRecord; RENDER_MAX_INSTANCES],
        render_buckets: &mut [RenderBucketDescriptor; RENDER_MAX_BUCKETS],
        audio_outbox: &mut [AudioCommandPacket; AUDIO_WASM_INBOX_CAPACITY],
        wasm_memory_pages: u32,
    ) {
        self.nav = None;
        aosoa.clear();
        arena.reset();
        self.acoustics.reset();
        self.camera = PlayerCameraState::default_arena_view();
        if let Some(proj) = pending_projection {
            self.camera.apply_projection(proj);
        }
        self.last_listener_pos = self.camera.curr_pos;
        self.last_listener_rot = self.camera.orientation();
        self.accumulator_s = 0.0;
        self.tick_count = 0;
        self.frame_count = 0;
        self.pending_pressed_latch = 0;

        // 1. Populate Tier-A (`0..10,000`): Static Colliders + Acoustic BVH + 10k Rapier Dynamic Bodies
        self.physics.init_static_scene(scene);
        self.physics.populate_stress_bodies(aosoa);

        // 2. Populate Tier-B Crowd (`10,000..42,000` = `32,000` orbital/flocking drones across Buckets 8..16)
        let crowd_start = TIER_A_RIGID_BODY_COUNT;
        let crowd_end = crowd_start + TIER_B_CROWD_COUNT;
        let omega = (0.35f32).sqrt();
        for entity_id in crowd_start..crowd_end {
            let idx = entity_id - crowd_start;
            // Golden-angle spiral distribution across radii `10m .. 108m` and heights `1.5m .. 22m`
            let frac = (idx as f32) / (TIER_B_CROWD_COUNT as f32);
            let radius = 10.0 + 98.0 * frac.sqrt();
            let theta = (idx as f32) * 2.399_963_1; // Golden angle `pi * (3 - sqrt(5))`
            let (cos_t, sin_t) = det_cos_sin(theta);
            let px = radius * cos_t;
            let pz = radius * sin_t;
            let py = 1.8 + ((idx % 17) as f32) * 1.15;

            // Tangential orbital velocity matching centripetal spring `omega = sqrt(0.35)`
            let speed = omega * radius * 0.55;
            let vx = -sin_t * speed;
            let vz = cos_t * speed;
            let spin = 1.2 + ((idx & 7) as f32) * 0.35;
            let bucket_id = 8 + ((idx & 7) as u8); // Buckets 8..16
            let (cos_h, sin_h) = det_cos_sin(0.5 * theta);
            let quat = [0.0, sin_h, 0.0, cos_h];

            aosoa.spawn_entity_at(
                entity_id,
                [px, py, pz],
                quat,
                0.55,
                1.15,
                [vx, 0.0, vz],
                spin,
                bucket_id,
                true,
            );
            // Conservative motion pad covers peak elliptical periapsis speed (`v_max = omega * radius`)
            // across a 60 Hz step so fast outer drones never pop at frustum boundaries even with `shadow_pad == 0`.
            aosoa.set_motion_pad(entity_id, (omega * radius * FIXED_DT_F32 * 1.25).min(2.5));
            aosoa.mask_tier_b_crowd.insert(entity_id);
        }

        // 3. Populate Tier-B Ballistic Shards (`42,000..50,000` = `8,000` bouncing shards across Buckets 16..31)
        let bal_start = crowd_end;
        let bal_end = STRESS_TOTAL_ENTITIES;
        for entity_id in bal_start..bal_end {
            let idx = entity_id - bal_start;
            let hash = idx.wrapping_mul(747_796_405).wrapping_add(2_891_336_453);
            let ux = ((hash & 0xFFFF) as f32) * (1.0 / 65535.0) - 0.5;
            let uz = (((hash >> 16) & 0xFFFF) as f32) * (1.0 / 65535.0) - 0.5;
            let px = ux * 170.0;
            let pz = uz * 170.0;
            let py = 2.0 + ((idx % 24) as f32) * 0.9;

            let vx = (uz * 14.0).clamp(-8.0, 8.0);
            let vy = 3.0 + ((idx & 7) as f32);
            let vz = (-ux * 14.0).clamp(-8.0, 8.0);
            let spin = 2.5 + ((idx & 3) as f32) * 0.8;
            let bucket_id = 16 + ((idx % 15) as u8); // Buckets 16..31

            aosoa.spawn_entity_at(
                entity_id,
                [px, py, pz],
                [0.0, 0.0, 0.0, 1.0],
                0.42,
                1.25,
                [vx, vy, vz],
                spin,
                bucket_id,
                true,
            );
            // Conservative motion pad covers peak bounce velocity (~16 m/s) across a 60 Hz step
            aosoa.set_motion_pad(entity_id, 0.45);
            aosoa.mask_tier_b_ballistic.insert(entity_id);
        }

        // 4. Optional on-demand NavWorld hydration when queued via `sim_nav_*` before `sim_init()`
        if let Some(queue) = nav_queue {
            if !queue.is_empty() {
                let mut nav = NavWorld::boxed_new();
                nav.grid.bake_static(self.physics.static_scene_mut());
                nav.apply_queue(queue, self.physics.static_scene_mut(), aosoa);
                self.nav = Some(nav);
            }
        }

        // 5. Seed spatialized 3D audio emitters into `audio_outbox`
        self.acoustics.begin_frame_outbox();
        self.acoustics.seed_scene_emitters(
            &self.physics,
            aosoa,
            self.camera.curr_pos,
            audio_outbox,
        );

        // 6. Run initial Frame-0 SIMD frustum cull & compaction so `RenderFrameHeader` is valid immediately
        self.publish_render_frame(
            0.0,
            aosoa,
            arena,
            render_header,
            render_instances,
            render_buckets,
            wasm_memory_pages,
        );
    }

    /// Advances one variable-rate display frame (`dt_seconds`), running `0..=3` fixed 60 Hz
    /// simulation ticks via Glenn Fiedler's accumulator, followed by SIMD Frustum Culling +
    /// `alpha` Interpolation Compaction. Returns the number of outgoing `AudioCommandPacket`s.
    #[allow(clippy::too_many_arguments)]
    pub fn step_frame(
        &mut self,
        dt_seconds: f32,
        input: &mut InputFrameState,
        aosoa: &mut AoSoAWorld,
        arena: &mut FrameBumpArena,
        render_header: &mut RenderFrameHeader,
        render_instances: &mut [RenderInstanceRecord; RENDER_MAX_INSTANCES],
        render_buckets: &mut [RenderBucketDescriptor; RENDER_MAX_BUCKETS],
        audio_outbox: &mut [AudioCommandPacket; AUDIO_WASM_INBOX_CAPACITY],
        wasm_memory_pages: u32,
    ) -> u32 {
        self.step_frame_internal(
            dt_seconds,
            input,
            aosoa,
            arena,
            render_header,
            render_instances,
            render_buckets,
            audio_outbox,
            wasm_memory_pages,
            false,
        )
    }

    /// Same as `step_frame`, preserving any pre-populated `audio_outbox` packets (used by lazy
    /// auto-init in `sim_step_frame` so the 24 seeded `AUDIO_OP_PLAY_VOICE` beacons are never lost).
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn step_frame_preserving_outbox(
        &mut self,
        dt_seconds: f32,
        input: &mut InputFrameState,
        aosoa: &mut AoSoAWorld,
        arena: &mut FrameBumpArena,
        render_header: &mut RenderFrameHeader,
        render_instances: &mut [RenderInstanceRecord; RENDER_MAX_INSTANCES],
        render_buckets: &mut [RenderBucketDescriptor; RENDER_MAX_BUCKETS],
        audio_outbox: &mut [AudioCommandPacket; AUDIO_WASM_INBOX_CAPACITY],
        wasm_memory_pages: u32,
    ) -> u32 {
        self.step_frame_internal(
            dt_seconds,
            input,
            aosoa,
            arena,
            render_header,
            render_instances,
            render_buckets,
            audio_outbox,
            wasm_memory_pages,
            true,
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn step_frame_internal(
        &mut self,
        dt_seconds: f32,
        input: &mut InputFrameState,
        aosoa: &mut AoSoAWorld,
        arena: &mut FrameBumpArena,
        render_header: &mut RenderFrameHeader,
        render_instances: &mut [RenderInstanceRecord; RENDER_MAX_INSTANCES],
        render_buckets: &mut [RenderBucketDescriptor; RENDER_MAX_BUCKETS],
        audio_outbox: &mut [AudioCommandPacket; AUDIO_WASM_INBOX_CAPACITY],
        wasm_memory_pages: u32,
        preserve_outbox: bool,
    ) -> u32 {
        arena.reset();
        if !preserve_outbox {
            self.acoustics.begin_frame_outbox();
        }

        let safe_dt = if dt_seconds.is_finite() && dt_seconds >= 0.0 {
            (dt_seconds as f64).min(MAX_ACCUM_FRAME_TIME_S)
        } else {
            0.0
        };

        // 1. Drain intra-frame input latches & apply 120Hz+ sub-frame camera look immediately
        self.pending_pressed_latch |= input.buttons_pressed_latch;
        input.buttons_pressed_latch = 0;
        input.buttons_released_latch = 0;

        let dx_px = input.mouse_dx_px();
        let dy_px = input.mouse_dy_px();
        input.mouse_dx_accum = 0;
        input.mouse_dy_accum = 0;
        input.wheel_accum = 0;

        let lx = input.gamepad_axis_f32(GAMEPAD_AXIS_LEFT_X);
        let ly = input.gamepad_axis_f32(GAMEPAD_AXIS_LEFT_Y);
        let rx = input.gamepad_axis_f32(GAMEPAD_AXIS_RIGHT_X);
        let ry = input.gamepad_axis_f32(GAMEPAD_AXIS_RIGHT_Y);
        let r2 = input.gamepad_axis_f32(GAMEPAD_AXIS_RIGHT_TRIGGER);

        self.camera.apply_mouse_look(dx_px, dy_px);

        // Edge-detect analog right trigger as `ACTION_PRIMARY_FIRE`, guarded against double-firing
        // when the gamepad transport already latched or holds `ACTION_PRIMARY_FIRE`.
        let trigger_now = r2 > 0.45;
        let primary_fire_bit = 1u64 << ACTION_PRIMARY_FIRE;
        if trigger_now
            && !self.camera.trigger_was_held
            && (self.pending_pressed_latch & primary_fire_bit) == 0
            && (input.buttons_held & primary_fire_bit) == 0
        {
            self.pending_pressed_latch |= primary_fire_bit;
        }
        self.camera.trigger_was_held = trigger_now;

        // 2. Glenn Fiedler Fixed-Timestep Accumulator Loop (`DT_FIXED = 1/60 s`)
        self.accumulator_s += safe_dt;
        let mut steps_taken = 0u32;

        while self.accumulator_s >= FIXED_DT_F64 && steps_taken < MAX_SIM_STEPS_PER_FRAME {
            if steps_taken == 0 {
                // Reserve `outbox[base..base+2]` for `SET_LISTENER_POS`/`SET_LISTENER_ROT` ahead
                // of any tick-emitted `PLAY_VOICE` / `STOP_VOICE` events.
                self.acoustics.reserve_listener_slots(audio_outbox);
            }
            self.step_fixed_60hz_tick(
                input.buttons_held,
                lx,
                ly,
                rx,
                ry,
                steps_taken,
                aosoa,
                arena,
                audio_outbox,
            );
            self.accumulator_s -= FIXED_DT_F64;
            steps_taken += 1;
        }
        if steps_taken == MAX_SIM_STEPS_PER_FRAME && self.accumulator_s >= FIXED_DT_F64 {
            // Drop excess lag residual beyond 3 substeps cleanly to `0.0` (avoids float `%`
            // leaving `FIXED_DT - 1e-17` and spiking `interp_alpha` to `0.999999`).
            self.accumulator_s = 0.0;
        }

        self.frame_count = self.frame_count.wrapping_add(1);
        let interp_alpha = ((self.accumulator_s / FIXED_DT_F64) as f32).clamp(0.0, 0.999_999);
        let listener_pos = self.camera.interpolated_pos(interp_alpha);
        let listener_rot = self.camera.interpolated_orientation(interp_alpha);

        // Emit coalesced listener & spatial voice updates ONCE per render frame so lag-spike
        // multi-substep frames never emit 3x redundant updates or overflow Mode B 128-packet batches!
        // On 120Hz+ presentation-only frames (`steps_taken == 0`), still emit `SetListenerPos` +
        // `SetListenerRot` using interpolated `alpha` whenever camera pose changed.
        if steps_taken > 0 {
            self.acoustics.flush_frame_spatial_packets(
                self.tick_count,
                listener_pos,
                listener_rot,
                audio_outbox,
            );
            self.last_listener_pos = listener_pos;
            self.last_listener_rot = listener_rot;
        } else {
            let pos_moved = (listener_pos - self.last_listener_pos).length_squared() > 1.0e-8;
            let rot_moved = listener_rot.dot(self.last_listener_rot).abs() < 0.999_999;
            if pos_moved || rot_moved {
                self.acoustics.flush_listener_only(
                    self.tick_count,
                    listener_pos,
                    listener_rot,
                    audio_outbox,
                );
                self.last_listener_pos = listener_pos;
                self.last_listener_rot = listener_rot;
            }
        }

        // 3. Presentation Pass: SIMD 6-Plane Frustum Cull + Lazy `nlerp` + Bucket Compaction
        self.publish_render_frame(
            interp_alpha,
            aosoa,
            arena,
            render_header,
            render_instances,
            render_buckets,
            wasm_memory_pages,
        );

        self.acoustics.outbox_len()
    }

    #[allow(clippy::too_many_arguments)]
    fn step_fixed_60hz_tick(
        &mut self,
        held_mask: u64,
        lx: f32,
        ly: f32,
        rx: f32,
        ry: f32,
        substep_index: u32,
        aosoa: &mut AoSoAWorld,
        arena: &mut FrameBumpArena,
        audio_outbox: &mut [AudioCommandPacket; AUDIO_WASM_INBOX_CAPACITY],
    ) {
        self.tick_count = self.tick_count.wrapping_add(1);

        // A. Fixed-timestep gamepad stick look + player camera locomotion
        self.camera.step_fixed_stick_look(rx, ry, FIXED_DT_F32);
        self.camera
            .step_fixed_locomotion(held_mask, lx, ly, FIXED_DT_F32);

        // B. Latched left-click / R2 projectile spawn (`ACTION_PRIMARY_FIRE`)
        if (self.pending_pressed_latch & (1u64 << ACTION_PRIMARY_FIRE)) != 0 {
            let cam_rot = self.camera.orientation();
            let fwd = cam_rot * (-Vec3::Z);
            let muzzle = self.camera.curr_pos + fwd * 1.35 + Vec3::new(0.0, -0.15, 0.0);
            let proj_vel = fwd * 44.0 + Vec3::new(0.0, 2.2, 0.0);
            let proj_entity =
                self.physics
                    .fire_projectile(muzzle.to_array(), proj_vel.to_array(), aosoa);
            let voice_origin = aosoa.entity_position(proj_entity);
            self.acoustics
                .emit_projectile_fire_voice(proj_entity, voice_origin, audio_outbox);
        }
        self.pending_pressed_latch = 0;

        // C. Tier-A Full Rigid-Body Physics Step + Awake-Only Sync (`10k` bodies, `<= 2.2k` awake)
        self.physics.step_and_sync_awake(FIXED_DT_F32, aosoa);

        // D1. Optional Flow-Field Navigation & Near-Field Avoidance (`arena.mark/rewind` guaranteed!)
        let nav_active = if let Some(nav) = self.nav.as_mut() {
            let run_avoidance = substep_index == 0;
            nav.step_tick(
                self.physics.static_scene_mut(),
                aosoa,
                arena,
                self.tick_count,
                FIXED_DT_F32,
                run_avoidance,
            );
            nav.has_active_agents()
        } else {
            false
        };

        // D2. Tier-B Strict IEEE-754 SIMD128 Crowd & Ballistic Integration (`40k` AoSoA entities)
        if nav_active {
            step_tier_b_nav_entities_simd(aosoa, FIXED_DT_F32);
        } else {
            step_tier_b_entities_simd(aosoa, FIXED_DT_F32);
        }

        // E. Wright-Phased 5-Ray Cross-Aperture BVH Acoustic Occlusion Tick (`<= 200` rays/tick)
        self.acoustics.step_60hz_acoustics_tick(
            self.tick_count,
            self.camera.curr_pos,
            &self.physics,
            aosoa,
            audio_outbox,
        );
    }

    #[allow(clippy::too_many_arguments)]
    fn publish_render_frame(
        &self,
        interp_alpha: f32,
        aosoa: &AoSoAWorld,
        arena: &mut FrameBumpArena,
        render_header: &mut RenderFrameHeader,
        render_instances: &mut [RenderInstanceRecord; RENDER_MAX_INSTANCES],
        render_buckets: &mut [RenderBucketDescriptor; RENDER_MAX_BUCKETS],
        wasm_memory_pages: u32,
    ) {
        let cam_pos = self.camera.interpolated_pos(interp_alpha);
        let cam_rot = self.camera.interpolated_orientation(interp_alpha);
        // `3.5m` shadow padding retains near-frustum off-screen shadow casters
        let frustum = FrustumPlanes::from_camera(
            cam_pos,
            cam_rot,
            self.camera.fov_y_rad,
            self.camera.aspect_ratio,
            self.camera.near_plane,
            self.camera.far_plane,
            3.5,
        );

        let (visible_count, bucket_count) = cull_and_compact_visible_instances(
            aosoa,
            &frustum,
            interp_alpha,
            arena,
            render_instances,
            render_buckets,
        );

        #[cfg(target_arch = "wasm32")]
        let (instance_buf_byte_offset, bucket_buf_byte_offset) = (
            render_instances.as_ptr() as usize as u32,
            render_buckets.as_ptr() as usize as u32,
        );
        // On 64-bit native hosts (tests/benches), these 32-bit Wasm linear-memory offsets are
        // intentionally truncated; native callers access the static slices directly.
        #[cfg(not(target_arch = "wasm32"))]
        let (instance_buf_byte_offset, bucket_buf_byte_offset) = (
            (render_instances.as_ptr() as usize & (u32::MAX as usize)) as u32,
            (render_buckets.as_ptr() as usize & (u32::MAX as usize)) as u32,
        );

        render_header.magic_version = RENDER_FRAME_MAGIC;
        render_header.wasm_memory_pages = wasm_memory_pages;
        render_header.frame_index = self.frame_count;
        render_header.interp_alpha = interp_alpha;
        render_header.instance_buf_byte_offset = instance_buf_byte_offset;
        render_header.visible_instance_count = visible_count;
        render_header.bucket_buf_byte_offset = bucket_buf_byte_offset;
        render_header.active_bucket_count = bucket_count;
        // NOTE (Infinite-Far Contract): `camera_origin_and_far[3]` exposes `self.camera.far_plane`
        // verbatim — including `+f32::INFINITY` when an infinite reversed-Z projection is set via
        // `sim_set_camera_projection`. Standard-Z renderers consuming this field must guard/clamp
        // non-finite values or use an infinite reversed-Z projection matrix.
        render_header.camera_origin_and_far =
            [cam_pos.x, cam_pos.y, cam_pos.z, self.camera.far_plane];
        render_header.camera_rot_quat = cam_rot.to_array();
    }
}
