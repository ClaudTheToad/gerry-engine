//! Glenn Fiedler 60 Hz Fixed-Timestep Accumulator, 120Hz+ Latch-Preserving Player Camera
//! Controller, and 50,000-Entity Hybrid 2-Tier Stress World Orchestrator.
//!
//! Ref: Glenn Fiedler, *Fix Your Timestep! ("Free the physics" & "The final touch")*.

use crate::acoustics::AcousticScheduler;
use crate::aosoa::AoSoAWorld;
use crate::arena::FrameBumpArena;
use crate::physics::{
    build_static_scene_boxes, PhysicsBackend, StaticBoxColliderDesc, STATIC_SCENE_BOX_COUNT,
    TIER_A_RIGID_BODY_COUNT,
};
use crate::simd_kernels::{
    cull_and_compact_visible_instances, step_tier_b_entities_simd, FrustumPlanes,
};
use engine_abi::{
    AudioCommandPacket, InputFrameState, RenderBucketDescriptor, RenderFrameHeader,
    RenderInstanceRecord, ACTION_CROUCH, ACTION_JUMP, ACTION_MOVE_BACKWARD, ACTION_MOVE_FORWARD,
    ACTION_MOVE_LEFT, ACTION_MOVE_RIGHT, ACTION_PRIMARY_FIRE, ACTION_SPRINT,
    AUDIO_WASM_INBOX_CAPACITY, GAMEPAD_AXIS_LEFT_X, GAMEPAD_AXIS_LEFT_Y,
    GAMEPAD_AXIS_RIGHT_TRIGGER, GAMEPAD_AXIS_RIGHT_X, GAMEPAD_AXIS_RIGHT_Y, RENDER_FRAME_MAGIC,
    RENDER_MAX_BUCKETS, RENDER_MAX_INSTANCES,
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

/// First-person / free-fly 120Hz+ camera controller driven by `InputFrameState`.
#[derive(Copy, Clone, Debug)]
pub struct PlayerCameraState {
    pub prev_pos: Vec3,
    pub curr_pos: Vec3,
    pub yaw_rad: f32,
    pub pitch_rad: f32,
    pub fov_y_rad: f32,
    pub aspect_ratio: f32,
    pub near_plane: f32,
    pub far_plane: f32,
    trigger_was_held: bool,
}

impl PlayerCameraState {
    pub fn default_arena_view() -> Self {
        // Positioned overlooking the central active arena, pillars, and occlusion chamber
        let start = Vec3::new(0.0, 7.5, 30.0);
        Self {
            prev_pos: start,
            curr_pos: start,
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
    pub fn orientation(&self) -> Quat {
        Quat::from_rotation_y(self.yaw_rad) * Quat::from_rotation_x(self.pitch_rad)
    }

    #[inline]
    pub fn interpolated_pos(&self, alpha: f32) -> Vec3 {
        self.prev_pos.lerp(self.curr_pos, alpha.clamp(0.0, 1.0))
    }

    /// Applies sub-frame coalesced Q24.8 mouse look + right-stick look immediately on EVERY
    /// render frame (120Hz/240Hz) so camera orientation never suffers 60Hz tick quantization.
    pub fn apply_render_frame_look(
        &mut self,
        dx_px: f32,
        dy_px: f32,
        rx_axis: f32,
        ry_axis: f32,
        render_dt: f32,
    ) {
        const MOUSE_SENS_RAD_PER_PX: f32 = 0.0022;
        const STICK_SENS_RAD_PER_SEC: f32 = 2.6;
        let max_pitch = 88.5f32.to_radians();

        self.yaw_rad -=
            dx_px * MOUSE_SENS_RAD_PER_PX + rx_axis * STICK_SENS_RAD_PER_SEC * render_dt;
        // Wrap yaw into `[-PI, PI]` for float precision longevity
        if self.yaw_rad > core::f32::consts::PI || self.yaw_rad < -core::f32::consts::PI {
            self.yaw_rad = self.yaw_rad.rem_euclid(core::f32::consts::TAU);
            if self.yaw_rad > core::f32::consts::PI {
                self.yaw_rad -= core::f32::consts::TAU;
            }
        }
        self.pitch_rad = (self.pitch_rad
            - dy_px * MOUSE_SENS_RAD_PER_PX
            - ry_axis * STICK_SENS_RAD_PER_SEC * render_dt)
            .clamp(-max_pitch, max_pitch);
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
    pub camera: PlayerCameraState,
    pub static_boxes: [StaticBoxColliderDesc; STATIC_SCENE_BOX_COUNT],
    pub accumulator_s: f64,
    pub tick_count: u32,
    pub frame_count: u32,
    /// Latched intra-frame button presses preserved across 120Hz/240Hz render frames where `0`
    /// fixed 60 Hz physics ticks run, guaranteeing ZERO dropped sub-frame click taps!
    pending_pressed_latch: u64,
    pending_released_latch: u64,
}

impl<B: PhysicsBackend> WorldSimulation<B> {
    pub fn new(physics: B) -> Self {
        Self {
            physics,
            acoustics: AcousticScheduler::new(),
            camera: PlayerCameraState::default_arena_view(),
            static_boxes: build_static_scene_boxes(),
            accumulator_s: 0.0,
            tick_count: 0,
            frame_count: 0,
            pending_pressed_latch: 0,
            pending_released_latch: 0,
        }
    }

    /// Initializes the complete 50,000-entity Hybrid 2-Tier stress world (`10k` Rapier + `40k` AoSoA)
    /// and computes an initial Frame-0 culled render buffer + seed audio packets.
    #[allow(clippy::too_many_arguments)]
    pub fn init_world(
        &mut self,
        aosoa: &mut AoSoAWorld,
        arena: &mut FrameBumpArena,
        render_header: &mut RenderFrameHeader,
        render_instances: &mut [RenderInstanceRecord; RENDER_MAX_INSTANCES],
        render_buckets: &mut [RenderBucketDescriptor; RENDER_MAX_BUCKETS],
        audio_outbox: &mut [AudioCommandPacket; AUDIO_WASM_INBOX_CAPACITY],
        wasm_memory_pages: u32,
    ) {
        aosoa.clear();
        arena.reset();
        self.acoustics.reset();
        self.camera = PlayerCameraState::default_arena_view();
        self.static_boxes = build_static_scene_boxes();
        self.accumulator_s = 0.0;
        self.tick_count = 0;
        self.frame_count = 0;
        self.pending_pressed_latch = 0;
        self.pending_released_latch = 0;

        // 1. Populate Tier-A (`0..10,000`): 10,000 Rapier Rigid Bodies + 24 Static Slabs + PLOC BVH
        self.physics.init_stress_world(&self.static_boxes, aosoa);

        // 2. Populate Tier-B Crowd (`10,000..42,000` = `32,000` orbital/flocking drones across Buckets 8..16)
        let crowd_start = TIER_A_RIGID_BODY_COUNT;
        let crowd_end = crowd_start + TIER_B_CROWD_COUNT;
        for entity_id in crowd_start..crowd_end {
            let idx = entity_id - crowd_start;
            // Golden-angle spiral distribution across radii `10m .. 108m` and heights `1.5m .. 22m`
            let frac = (idx as f32) / (TIER_B_CROWD_COUNT as f32);
            let radius = 10.0 + 98.0 * frac.sqrt();
            let theta = (idx as f32) * 2.399_963_1; // Golden angle `pi * (3 - sqrt(5))`
            let px = radius * theta.cos();
            let pz = radius * theta.sin();
            let py = 1.8 + ((idx % 17) as f32) * 1.15;

            // Tangential orbital velocity matching centripetal spring `omega = sqrt(0.35)`
            let speed = (0.35f32).sqrt() * radius * 0.55;
            let vx = -theta.sin() * speed;
            let vz = theta.cos() * speed;
            let spin = 1.2 + ((idx & 7) as f32) * 0.35;
            let bucket_id = 8 + ((idx & 7) as u8); // Buckets 8..16
            let yaw_half = 0.5 * theta;
            let quat = [0.0, yaw_half.sin(), 0.0, yaw_half.cos()];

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
            // Conservative motion pad covers `prev -> curr` orbital displacement across a 60 Hz step
            aosoa.set_motion_pad(entity_id, (speed * FIXED_DT_F32 * 1.5).min(2.5));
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

        // 4. Seed spatialized 3D audio emitters into `audio_outbox`
        self.acoustics.begin_frame_outbox();
        self.acoustics.seed_scene_emitters(
            &self.physics,
            aosoa,
            self.camera.curr_pos,
            audio_outbox,
        );

        // 5. Run initial Frame-0 SIMD frustum cull & compaction so `RenderFrameHeader` is valid immediately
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
        arena.reset();
        self.acoustics.begin_frame_outbox();

        let safe_dt = if dt_seconds.is_finite() && dt_seconds >= 0.0 {
            (dt_seconds as f64).min(MAX_ACCUM_FRAME_TIME_S)
        } else {
            0.0
        };

        // 1. Drain intra-frame input latches & apply 120Hz+ sub-frame camera look immediately
        self.pending_pressed_latch |= input.buttons_pressed_latch;
        self.pending_released_latch |= input.buttons_released_latch;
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

        self.camera
            .apply_render_frame_look(dx_px, dy_px, rx, ry, safe_dt as f32);

        // Edge-detect analog right trigger as `ACTION_PRIMARY_FIRE`
        let trigger_now = r2 > 0.45;
        if trigger_now && !self.camera.trigger_was_held {
            self.pending_pressed_latch |= 1u64 << ACTION_PRIMARY_FIRE;
        }
        self.camera.trigger_was_held = trigger_now;

        // 2. Glenn Fiedler Fixed-Timestep Accumulator Loop (`DT_FIXED = 1/60 s`)
        self.accumulator_s += safe_dt;
        let mut steps_taken = 0u32;

        while self.accumulator_s >= FIXED_DT_F64 && steps_taken < MAX_SIM_STEPS_PER_FRAME {
            self.step_fixed_60hz_tick(input.buttons_held, lx, ly, aosoa, audio_outbox);
            self.accumulator_s -= FIXED_DT_F64;
            steps_taken += 1;
        }
        if steps_taken == MAX_SIM_STEPS_PER_FRAME && self.accumulator_s >= FIXED_DT_F64 {
            // Drop excess lag residual beyond 3 substeps to prevent spiral-of-death
            self.accumulator_s %= FIXED_DT_F64;
        }

        // Emit coalesced listener & spatial voice updates ONCE per render frame so lag-spike
        // multi-substep frames never emit 3x redundant updates or overflow Mode B 128-packet batches!
        if steps_taken > 0 {
            self.acoustics.flush_frame_spatial_packets(
                self.tick_count,
                self.camera.curr_pos,
                self.camera.orientation(),
                audio_outbox,
            );
        }

        self.frame_count = self.frame_count.wrapping_add(1);
        let interp_alpha = ((self.accumulator_s / FIXED_DT_F64) as f32).clamp(0.0, 0.999_999);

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

    fn step_fixed_60hz_tick(
        &mut self,
        held_mask: u64,
        lx: f32,
        ly: f32,
        aosoa: &mut AoSoAWorld,
        audio_outbox: &mut [AudioCommandPacket; AUDIO_WASM_INBOX_CAPACITY],
    ) {
        self.tick_count = self.tick_count.wrapping_add(1);

        // A. Player camera locomotion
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
            self.acoustics
                .emit_projectile_fire_voice(proj_entity, muzzle.to_array(), audio_outbox);
        }
        self.pending_pressed_latch = 0;
        self.pending_released_latch = 0;

        // C. Tier-A Full Rigid-Body Physics Step + Awake-Only Sync (`10k` bodies, `<= 2.2k` awake)
        self.physics.step_and_sync_awake(FIXED_DT_F32, aosoa);

        // D. Tier-B Strict IEEE-754 SIMD128 Crowd & Ballistic Integration (`40k` AoSoA entities)
        step_tier_b_entities_simd(aosoa, FIXED_DT_F32);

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
        let cam_rot = self.camera.orientation();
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

        render_header.magic_version = RENDER_FRAME_MAGIC;
        render_header.wasm_memory_pages = wasm_memory_pages;
        render_header.frame_index = self.frame_count;
        render_header.interp_alpha = interp_alpha;
        render_header.instance_buf_byte_offset = render_instances.as_ptr() as usize as u32;
        render_header.visible_instance_count = visible_count;
        render_header.bucket_buf_byte_offset = render_buckets.as_ptr() as usize as u32;
        render_header.active_bucket_count = bucket_count;
        render_header.camera_origin_and_far =
            [cam_pos.x, cam_pos.y, cam_pos.z, self.camera.far_plane];
        render_header.camera_rot_quat = cam_rot.to_array();
    }
}
