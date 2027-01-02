//! Glenn Fiedler 60 Hz Fixed-Timestep Accumulator, 120Hz+ Latch-Preserving Player Camera
//! Controller, and 50,000-Entity Hybrid 2-Tier Stress World Orchestrator.
//!
//! Ref: Glenn Fiedler, *Fix Your Timestep! ("Free the physics" & "The final touch")*.

use crate::acoustics::{AcousticScheduler, EndedVoiceEvent};
use crate::ai::AiWorld;
use crate::anim::AnimWorld;
use crate::aosoa::AoSoAWorld;
use crate::arena::FrameBumpArena;
use crate::commands::{
    drain_and_apply_commands_with_polish, flush_collision_and_voice_events,
    reset_event_buffer_frame,
};
use crate::entities::EntityRegistry;
use crate::hierarchy::TransformHierarchy;
use crate::nav::{NavCmdQueue, NavWorld};
use crate::physics::{det_cos_sin, PhysicsBackend, PhysicsCollisionEvent, TIER_A_RIGID_BODY_COUNT};
use crate::simd_kernels::{
    cull_and_compact_visible_instances_full, step_anim_phase_simd, step_tier_b_entities_simd,
    step_tier_b_nav_entities_filtered_simd, FrustumPlanes, MAX_CAMERA_ASPECT, MAX_CAMERA_FOV_Y_RAD,
    MIN_CAMERA_ASPECT, MIN_CAMERA_FAR_SPAN, MIN_CAMERA_FOV_Y_RAD, MIN_CAMERA_NEAR,
};
#[cfg(feature = "vertical-slice")]
use crate::slice::SliceWorld;
use crate::static_scene::StaticScene;
#[cfg(feature = "vertical-slice")]
use gerry_abi::SliceStateHeader;
#[cfg(feature = "deterministic")]
use gerry_abi::RENDER_FRAME_FLAG_DETERMINISTIC;
#[cfg(all(target_arch = "wasm32", target_feature = "relaxed-simd"))]
use gerry_abi::RENDER_FRAME_FLAG_RELAXED_SIMD;
#[cfg(feature = "vertical-slice")]
use gerry_abi::WORLD_FLAG_BUILTIN_SLICE;
use gerry_abi::{
    AiBudgetConfig, AudioCommandPacket, DebugDrawBuffer, DynamicShapeSpec, GameCommandBuffer,
    GameEventBuffer, GameUiStateBuffer, InputFrameState, RenderAnimHeader, RenderBucketDescriptor,
    RenderFrameHeader, RenderInstanceRecord, StaticBoxColliderDesc, WorldBuildTables, WorldConfig,
    ACTION_CROUCH, ACTION_JUMP, ACTION_MOVE_BACKWARD, ACTION_MOVE_FORWARD, ACTION_MOVE_LEFT,
    ACTION_MOVE_RIGHT, ACTION_PRIMARY_FIRE, ACTION_SPRINT, AUDIO_WASM_INBOX_CAPACITY,
    COHORT_FLAG_ANIMATED, DEBUG_MASK_ALL, DEBUG_MASK_FLOW_FIELD, DEBUG_MASK_NOISE,
    GAMEPAD_AXIS_LEFT_X, GAMEPAD_AXIS_LEFT_Y, GAMEPAD_AXIS_RIGHT_TRIGGER, GAMEPAD_AXIS_RIGHT_X,
    GAMEPAD_AXIS_RIGHT_Y, GAME_EVENT_CAPACITY, GAME_MAX_COHORTS, GAME_MAX_DYNAMIC_SHAPES,
    GAME_NONE_ENTITY, GAME_WORLD_MODE_EMPTY, GAME_WORLD_MODE_HORDE, GAME_WORLD_MODE_SLICE,
    GAME_WORLD_MODE_STRESS, GERRY_ABI_VERSION, RENDER_FRAME_FLAG_CULL_LOCKED,
    RENDER_FRAME_FLAG_DIM2, RENDER_FRAME_FLAG_HASH_VALID, RENDER_FRAME_FLAG_POLISH_ACTIVE,
    RENDER_FRAME_MAGIC, RENDER_MAX_BUCKETS, RENDER_MAX_INSTANCES, SIM_OOM_AI, SIM_OOM_DEBUG_DRAW,
    SIM_OOM_HIERARCHY, SIM_OOM_POLISH, STATIC_SCENE_BOX_COUNT, WORLD_FLAG_AI_ENABLED,
    WORLD_FLAG_BUILTIN_FIRE, WORLD_FLAG_BUILTIN_PLAYER, WORLD_FLAG_DEBUG_DRAW_ENABLED,
    WORLD_FLAG_DETERMINISTIC, WORLD_FLAG_HIERARCHY_ENABLED, WORLD_FLAG_NAV_ENABLED,
    WORLD_FLAG_POLISH_ENABLED, WORLD_FLAG_STRESS_DEMO,
};
use gerry_polish::{FrameTelemetryRing, PolishWorld, RendererBackendKind};
use glam::{Quat, Vec2, Vec3};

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
    pub external_quat: Option<Quat>,
    pub prev_external_quat: Quat,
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
            external_quat: None,
            prev_external_quat: Quat::IDENTITY,
            trigger_was_held: false,
        }
    }

    #[inline]
    pub fn set_external_pose(&mut self, pos: Vec3, quat: Quat) {
        self.prev_pos = pos;
        self.curr_pos = pos;
        let q = if quat.is_finite() && quat.length_squared() > 1.0e-12 {
            quat.normalize()
        } else {
            Quat::IDENTITY
        };
        self.prev_external_quat = q;
        self.external_quat = Some(q);
    }

    #[inline]
    pub fn set_builtin_mode(&mut self, builtin: bool) {
        if builtin {
            self.external_quat = None;
        } else if self.external_quat.is_none() {
            let q = self.orientation();
            self.prev_external_quat = q;
            self.external_quat = Some(q);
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
        if let Some(q) = self.external_quat {
            return q;
        }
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
        if let Some(q) = self.external_quat {
            return self.prev_external_quat.slerp(q, a);
        }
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

/// Optional runtime ABI buffers passed into configured `step_frame` / `step_ticks` calls.
pub struct ApiRuntimeBuffers<'a> {
    pub cmd_buf: &'a mut GameCommandBuffer,
    pub event_buf: &'a mut GameEventBuffer,
    pub ui_state: &'a mut GameUiStateBuffer,
    pub anim_header: &'a mut RenderAnimHeader,
    #[cfg(feature = "vertical-slice")]
    pub slice_header: &'a mut SliceStateHeader,
}

#[inline(never)]
pub(crate) fn alloc_default_polish_world(fov_y_rad: f32) -> Box<PolishWorld> {
    let mut pw = Box::new(PolishWorld::new(
        RendererBackendKind::WebGpu,
        FrameTelemetryRing::DEFAULT_TARGET_US,
        256 * 1024 * 1024,
        false,
    ));
    pw.bucket_lod_tier.fill(255);
    #[cfg(feature = "deterministic")]
    pw.governor.set_deterministic_lock(true);
    let half = 0.5 * fov_y_rad.clamp(MIN_CAMERA_FOV_Y_RAD, MAX_CAMERA_FOV_Y_RAD);
    let sc = Vec2::from_angle(half);
    let tan_half = (sc.y / sc.x.max(1.0e-6)).max(1.0e-4);
    pw.set_projection(pw.viewport_height_px, tan_half);
    pw
}

#[inline(never)]
pub(crate) fn alloc_boxed_debug_draw() -> Box<DebugDrawBuffer> {
    let layout = std::alloc::Layout::new::<DebugDrawBuffer>();
    // SAFETY: `DebugDrawBuffer` is `Pod + Zeroable`, valid for all-zero bit patterns.
    let ptr = unsafe { std::alloc::alloc_zeroed(layout) as *mut DebugDrawBuffer };
    if ptr.is_null() {
        std::alloc::handle_alloc_error(layout);
    }
    // SAFETY: `ptr` belongs to the global allocator with `Layout::new::<DebugDrawBuffer>()`.
    unsafe { Box::from_raw(ptr) }
}

/// Top-level monomorphized Simulation Coordinator owning the physics solver, acoustic scheduler,
/// Fiedler timestep accumulator, and player camera state.
pub struct WorldSimulation<B: PhysicsBackend> {
    pub physics: B,
    pub acoustics: AcousticScheduler,
    pub nav: Option<Box<NavWorld>>,
    pub ai: Option<Box<AiWorld>>,
    pub debug_draw: Option<Box<DebugDrawBuffer>>,
    pub debug_draw_mask: u32,
    pub ai_budget: AiBudgetConfig,
    pub cohort_ai_words: [u32; GAME_MAX_COHORTS],
    pub entities: Option<Box<EntityRegistry>>,
    pub anim: Option<Box<AnimWorld>>,
    pub hierarchy: Option<Box<TransformHierarchy>>,
    pub polish: Option<Box<PolishWorld>>,
    pub locked_cull_pose: Option<(Vec3, Quat)>,
    #[cfg(feature = "vertical-slice")]
    pub slice: Option<Box<SliceWorld>>,
    pub mode: u32,
    pub world_flags: u32,
    pub seed: u32,
    pub difficulty: u32,
    pub frustum_pad: f32,
    pub fixed_dt_f64: f64,
    pub fixed_dt_f32: f32,
    pub max_substeps: u32,
    pub last_cull_duration_us_q8: u32,
    pub last_command_dropped: u32,
    pub last_command_invalid: bool,
    pub last_oom_mask: u32,
    pub dynamic_shapes: [DynamicShapeSpec; GAME_MAX_DYNAMIC_SHAPES],
    pub dynamic_shape_count: usize,
    pub col_events_scratch: Vec<PhysicsCollisionEvent>,
    pub ended_voices_scratch: Vec<EndedVoiceEvent>,
    pub pending_slice_restart: bool,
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
            ai: None,
            debug_draw: None,
            debug_draw_mask: 0,
            ai_budget: AiBudgetConfig::balanced(),
            cohort_ai_words: [0; GAME_MAX_COHORTS],
            entities: None,
            anim: None,
            hierarchy: None,
            polish: None,
            locked_cull_pose: None,
            #[cfg(feature = "vertical-slice")]
            slice: None,
            mode: GAME_WORLD_MODE_STRESS,
            world_flags: WORLD_FLAG_STRESS_DEMO
                | WORLD_FLAG_BUILTIN_PLAYER
                | WORLD_FLAG_BUILTIN_FIRE,
            seed: 1,
            difficulty: 1,
            frustum_pad: 3.5,
            fixed_dt_f64: FIXED_DT_F64,
            fixed_dt_f32: FIXED_DT_F32,
            max_substeps: MAX_SIM_STEPS_PER_FRAME,
            last_cull_duration_us_q8: 0,
            last_command_dropped: 0,
            last_command_invalid: false,
            last_oom_mask: 0,
            dynamic_shapes: [DynamicShapeSpec::zeroed(); GAME_MAX_DYNAMIC_SHAPES],
            dynamic_shape_count: 0,
            col_events_scratch: Vec::with_capacity(GAME_EVENT_CAPACITY),
            ended_voices_scratch: Vec::with_capacity(256),
            pending_slice_restart: false,
            last_listener_pos: camera.curr_pos,
            last_listener_rot: camera.orientation(),
            camera,
            accumulator_s: 0.0,
            tick_count: 0,
            frame_count: 0,
            pending_pressed_latch: 0,
        }
    }

    #[inline(always)]
    pub fn is_slice_active(&self) -> bool {
        #[cfg(feature = "vertical-slice")]
        {
            self.slice.is_some()
        }
        #[cfg(not(feature = "vertical-slice"))]
        {
            false
        }
    }

    /// Lazily allocates [`NavWorld`] on the heap (zero `.bss` cost in Stress mode) and bakes its grid.
    pub fn ensure_nav(&mut self) -> &mut NavWorld {
        let physics = &mut self.physics;
        self.nav.get_or_insert_with(|| {
            let mut nav = NavWorld::boxed_new();
            nav.grid.bake_static(physics.static_scene_mut());
            nav
        })
    }

    /// Lazily allocates [`AiWorld`] on the heap (zero `.bss` cost in Stress mode).
    pub fn ensure_ai(&mut self) -> &mut AiWorld {
        let budget = self.ai_budget;
        let seed = self.seed;
        self.ai
            .get_or_insert_with(|| AiWorld::boxed_with_budget(budget, seed))
    }

    /// Lazily allocates [`PolishWorld`] on the heap (zero `.bss` / heap cost when disabled).
    pub fn ensure_polish(&mut self) -> &mut PolishWorld {
        let fov_y = self.camera.fov_y_rad;
        self.polish
            .get_or_insert_with(|| alloc_default_polish_world(fov_y))
    }

    /// Lazily allocates [`DebugDrawBuffer`] on the heap (`131,136 B`, zero `.bss` cost unless enabled).
    pub fn ensure_debug_draw(&mut self) -> &mut DebugDrawBuffer {
        self.debug_draw.get_or_insert_with(alloc_boxed_debug_draw)
    }

    /// Computes a deterministic 64-bit FNV-1a simulation state digest across all active worlds.
    pub fn compute_state_hash(&self, aosoa: &AoSoAWorld) -> u64 {
        #[cfg(feature = "vertical-slice")]
        if let Some(sw) = self.slice.as_ref() {
            return sw.state_hash;
        }
        let mut h = 0xCBF2_9CE4_8422_2325u64;
        let mut mix_u32 = |v: u32| {
            h ^= v as u64;
            h = h.wrapping_mul(0x0100_0000_01B3);
        };
        #[inline]
        fn f_bits(v: f32) -> u32 {
            if v == 0.0 {
                0
            } else {
                v.to_bits()
            }
        }
        mix_u32(self.tick_count);
        mix_u32(self.mode);
        mix_u32(aosoa.active_entity_count());
        if let Some(reg) = self.entities.as_ref() {
            reg.hash_state(&mut mix_u32);
        }
        aosoa.mask_active.for_each_entity(|eid| {
            let (p, q, s) = aosoa.entity_pose_scale(eid);
            let v = aosoa.entity_vel(eid);
            mix_u32(eid);
            mix_u32(f_bits(p[0]));
            mix_u32(f_bits(p[1]));
            mix_u32(f_bits(p[2]));
            mix_u32(f_bits(q[0]));
            mix_u32(f_bits(q[1]));
            mix_u32(f_bits(q[2]));
            mix_u32(f_bits(q[3]));
            mix_u32(f_bits(s));
            mix_u32(f_bits(v[0]));
            mix_u32(f_bits(v[1]));
            mix_u32(f_bits(v[2]));
        });
        self.physics.hash_awake_bodies(&mut mix_u32);
        if let Some(nav) = self.nav.as_ref() {
            let ninfo = nav.info();
            mix_u32(ninfo.grid_hash_lo);
            mix_u32(ninfo.grid_hash_hi);
            mix_u32(ninfo.flags);
        }
        if let Some(hier) = self.hierarchy.as_ref() {
            let hh = hier.compute_state_hash();
            mix_u32(hh as u32);
            mix_u32((hh >> 32) as u32);
        }
        if let Some(anim) = self.anim.as_ref() {
            anim.mask_anim_active.for_each_entity(|aid| {
                let c = (aid as usize) >> 2;
                let l = (aid as usize) & 3;
                mix_u32(aid);
                mix_u32(f_bits(anim.chunks[c].phase_curr[l]));
                mix_u32(anim.chunks[c].clip_a[l] as u32);
            });
        }
        if let Some(ai) = self.ai.as_ref() {
            let ah = ai.compute_state_hash();
            mix_u32(ah as u32);
            mix_u32((ah >> 32) as u32);
        }
        h
    }

    fn sync_debug_draw_frame(&mut self, aosoa: &AoSoAWorld, frame_epoch: u32, sync_ai_stats: bool) {
        let ai_mask = self.ai.as_ref().map_or(0, |a| a.budget.debug_mask);
        let eff_mask = (ai_mask | self.debug_draw_mask) & DEBUG_MASK_ALL;
        if eff_mask == 0 {
            if let Some(dbg) = self.debug_draw.as_deref_mut() {
                if dbg.header.count > 0 || dbg.header.category_mask != 0 {
                    dbg.begin_frame(0, frame_epoch, self.tick_count);
                }
            }
            return;
        }
        let dbg = self.debug_draw.get_or_insert_with(alloc_boxed_debug_draw);
        if (eff_mask & DEBUG_MASK_FLOW_FIELD) != 0 {
            if let Some(nav) = self.nav.as_mut() {
                if nav.tiles.sector_count == 0 || nav.tiles.seen_grid_hash != nav.grid.grid_hash {
                    let _ = nav.tiles.sync_with_grid(&mut nav.grid);
                }
            }
        }
        let use_xy = self.physics.static_scene().ground_axes()[1] == 1;
        if let Some(ai) = self.ai.as_mut() {
            ai.refresh_debug_draw(
                dbg,
                aosoa,
                self.entities.as_deref(),
                self.nav.as_deref(),
                Some(&self.acoustics),
                frame_epoch,
                self.tick_count,
                use_xy,
                sync_ai_stats,
            );
        } else {
            crate::ai::scheduler::emit_debug_draw(
                dbg,
                aosoa,
                self.entities.as_deref(),
                None,
                eff_mask,
                GAME_NONE_ENTITY,
                self.nav.as_deref(),
                None,
                Some(&self.acoustics),
                Some(self.physics.static_scene()),
                frame_epoch,
                self.tick_count,
                use_xy,
            );
        }
    }

    /// Estimates dynamic heap bytes held by simulation subsystems (zero-alloc read-only helper).
    pub fn estimated_heap_bytes(&self) -> u32 {
        let mut total = self.physics.estimated_heap_bytes() as u64;
        if self.nav.is_some() {
            total = total.saturating_add(core::mem::size_of::<NavWorld>() as u64);
        }
        if self.ai.is_some() {
            total = total.saturating_add(core::mem::size_of::<AiWorld>() as u64);
        }
        if self.debug_draw.is_some() {
            total = total.saturating_add(core::mem::size_of::<DebugDrawBuffer>() as u64);
        }
        if self.entities.is_some() {
            total = total.saturating_add(core::mem::size_of::<EntityRegistry>() as u64);
        }
        if self.anim.is_some() {
            total = total.saturating_add(core::mem::size_of::<AnimWorld>() as u64);
        }
        if self.hierarchy.is_some() {
            total = total.saturating_add(core::mem::size_of::<TransformHierarchy>() as u64);
        }
        if self.polish.is_some() {
            total = total.saturating_add(core::mem::size_of::<PolishWorld>() as u64);
        }
        #[cfg(feature = "vertical-slice")]
        if self.slice.is_some() {
            total = total.saturating_add(core::mem::size_of::<SliceWorld>() as u64);
        }
        total = total.saturating_add(
            (self.col_events_scratch.capacity() * core::mem::size_of::<PhysicsCollisionEvent>()
                + self.ended_voices_scratch.capacity() * core::mem::size_of::<EndedVoiceEvent>())
                as u64,
        );
        total.min(u32::MAX as u64) as u32
    }

    /// Configures a world from [`WorldConfig`] and [`WorldBuildTables`], cleanly dropping any prior
    /// heavy boxed subsystems BEFORE allocating the requested mode (`Empty`, `Slice`, `Horde`, `Stress`).
    ///
    /// NOTE: Intentionally writes idle metadata to `RenderFrameHeader` without calling
    /// `cull_and_compact_visible_instances_inner` so `sim_init_configured` stays free of
    /// `relaxed-simd` call-graph reachability in `xtask` Wasm checks.
    #[allow(clippy::too_many_arguments)]
    pub fn init_configured(
        &mut self,
        config: &WorldConfig,
        tables: &WorldBuildTables,
        committed_scene: Option<&StaticScene>,
        default_boxes: &[StaticBoxColliderDesc; STATIC_SCENE_BOX_COUNT],
        pending_projection: Option<CameraProjection>,
        nav_queue: Option<&mut NavCmdQueue>,
        aosoa: &mut AoSoAWorld,
        arena: &mut FrameBumpArena,
        render_header: &mut RenderFrameHeader,
        render_instances: &mut [RenderInstanceRecord; RENDER_MAX_INSTANCES],
        render_buckets: &mut [RenderBucketDescriptor; RENDER_MAX_BUCKETS],
        audio_outbox: &mut [AudioCommandPacket; AUDIO_WASM_INBOX_CAPACITY],
        anim_header: &mut RenderAnimHeader,
        #[cfg(feature = "vertical-slice")] slice_header: &mut SliceStateHeader,
        ui_state: &mut GameUiStateBuffer,
        cmd_buf: &mut GameCommandBuffer,
        event_buf: &mut GameEventBuffer,
        wasm_memory_pages: u32,
    ) {
        // 1. DROP BEFORE ALLOCATE: release prior heavy subsystems cleanly within 32 MiB Wasm budget.
        self.nav = None;
        self.ai = None;
        self.debug_draw = None;
        self.debug_draw_mask = (config.debug_draw_mask | config.ai_debug_mask()) & DEBUG_MASK_ALL;
        self.entities = None;
        self.anim = None;
        self.hierarchy = None;
        self.polish = None;
        self.locked_cull_pose = None;
        self.last_cull_duration_us_q8 = 0;
        self.last_command_dropped = 0;
        self.last_command_invalid = false;
        self.last_oom_mask = 0;
        #[cfg(feature = "vertical-slice")]
        {
            self.slice = None;
            *slice_header = SliceStateHeader::zeroed();
        }
        self.physics.init_static_scene(&StaticScene::empty());

        aosoa.clear();
        arena.reset();
        self.acoustics.reset();
        self.acoustics.begin_frame_outbox();
        render_instances.fill(RenderInstanceRecord::identity());
        render_buckets.fill(RenderBucketDescriptor::zeroed());
        *anim_header = RenderAnimHeader::zeroed();
        *ui_state = GameUiStateBuffer::zeroed();
        cmd_buf.header.magic = gerry_abi::GAME_CMD_MAGIC;
        cmd_buf.header.abi_version = GERRY_ABI_VERSION;
        cmd_buf.header.capacity = gerry_abi::GAME_CMD_CAPACITY as u32;
        cmd_buf.header.count = 0;
        cmd_buf.header.dropped = 0;
        cmd_buf.header.applied_total = 0;
        cmd_buf.header.frame_epoch = 0;
        cmd_buf.header.frame_dt_bits = 0;
        reset_event_buffer_frame(event_buf, 0);

        self.mode = config.mode;
        self.world_flags = config.flags;
        self.seed = config.seed.max(1);
        self.difficulty = config.difficulty;
        self.ai_budget = AiBudgetConfig::from_world_config(config);
        self.cohort_ai_words.fill(0);
        self.accumulator_s = 0.0;
        self.tick_count = 0;
        self.frame_count = 0;
        self.pending_pressed_latch = 0;
        self.pending_slice_restart = false;
        self.fixed_dt_f64 = if config.fixed_tick_hz > 0 {
            1.0 / (config.fixed_tick_hz as f64).clamp(15.0, 240.0)
        } else {
            FIXED_DT_F64
        };
        self.fixed_dt_f32 = self.fixed_dt_f64 as f32;
        self.max_substeps = if config.max_substeps > 0 {
            (config.max_substeps as u32).min(16)
        } else {
            MAX_SIM_STEPS_PER_FRAME
        };
        self.frustum_pad =
            if config.camera_frustum_pad.is_finite() && config.camera_frustum_pad > 0.0 {
                config.camera_frustum_pad
            } else {
                3.5
            };

        self.camera = PlayerCameraState::default_arena_view();
        if let Some(proj) = pending_projection {
            self.camera.apply_projection(proj);
        } else {
            if config.camera_fov_y_rad.is_finite()
                && (MIN_CAMERA_FOV_Y_RAD..=MAX_CAMERA_FOV_Y_RAD).contains(&config.camera_fov_y_rad)
            {
                self.camera.fov_y_rad = config.camera_fov_y_rad;
            }
            if config.camera_aspect.is_finite()
                && (MIN_CAMERA_ASPECT..=MAX_CAMERA_ASPECT).contains(&config.camera_aspect)
            {
                self.camera.aspect_ratio = config.camera_aspect;
            }
            if config.camera_near.is_finite() && config.camera_near >= MIN_CAMERA_NEAR {
                self.camera.near_plane = config.camera_near;
            }
            if (config.camera_far.is_infinite() && config.camera_far.is_sign_positive())
                || (config.camera_far.is_finite()
                    && config.camera_far >= self.camera.near_plane + MIN_CAMERA_FAR_SPAN)
            {
                self.camera.far_plane = config.camera_far;
            }
        }
        if config.camera_pos[0].is_finite()
            && config.camera_pos[1].is_finite()
            && config.camera_pos[2].is_finite()
            && (config.camera_pos != [0.0; 3] || config.mode != GAME_WORLD_MODE_SLICE)
        {
            self.camera.prev_pos = Vec3::from_array(config.camera_pos);
            self.camera.curr_pos = Vec3::from_array(config.camera_pos);
        }
        let q = Quat::from_array(config.camera_quat);
        if q.is_finite() && q.length_squared() > 1.0e-6 {
            let nq = q.normalize();
            if (self.world_flags & WORLD_FLAG_BUILTIN_PLAYER) == 0 {
                self.camera.external_quat = Some(nq);
                self.camera.prev_external_quat = nq;
            }
        }
        if (self.world_flags & WORLD_FLAG_BUILTIN_PLAYER) == 0 {
            self.camera.set_builtin_mode(false);
        }

        let shape_count = (config.dynamic_shape_count as usize).min(GAME_MAX_DYNAMIC_SHAPES);
        let cohort_count = (config.cohort_count as usize).min(GAME_MAX_COHORTS);
        self.dynamic_shape_count = shape_count;
        self.dynamic_shapes[..shape_count].copy_from_slice(&tables.shapes[..shape_count]);
        for (i, c) in tables.cohorts[..cohort_count].iter().enumerate() {
            self.cohort_ai_words[i] = c.ai_word();
            if c.mesh_id != 0 || c.material_id != 0 || c.flags != 0 {
                aosoa.cohorts[i] = crate::aosoa::CohortArchetype {
                    mesh_id: c.mesh_id,
                    material_id: c.material_id,
                };
            }
        }

        let has_gravity = config.gravity[0].is_finite()
            && config.gravity[1].is_finite()
            && config.gravity[2].is_finite()
            && (config.gravity[0] != 0.0 || config.gravity[1] != 0.0 || config.gravity[2] != 0.0);

        let fallback_scene;
        let base_scene = if let Some(sc) = committed_scene {
            sc
        } else {
            fallback_scene = StaticScene::from_default_boxes(default_boxes);
            &fallback_scene
        };

        match config.mode {
            GAME_WORLD_MODE_STRESS => {
                if shape_count == 0 && config.body_capacity == 0 {
                    self.physics.init_static_scene(base_scene);
                    self.physics.populate_stress_bodies(aosoa);
                    let crowd_start = TIER_A_RIGID_BODY_COUNT;
                    let crowd_end = crowd_start + TIER_B_CROWD_COUNT;
                    let omega = (0.35f32).sqrt();
                    for entity_id in crowd_start..crowd_end {
                        let idx = entity_id - crowd_start;
                        let frac = (idx as f32) / (TIER_B_CROWD_COUNT as f32);
                        let radius = 10.0 + 98.0 * frac.sqrt();
                        let theta = (idx as f32) * 2.399_963_1;
                        let (cos_t, sin_t) = det_cos_sin(theta);
                        let (cos_h, sin_h) = det_cos_sin(0.5 * theta);
                        aosoa.spawn_entity_at(
                            entity_id,
                            [
                                radius * cos_t,
                                1.8 + ((idx % 17) as f32) * 1.15,
                                radius * sin_t,
                            ],
                            [0.0, sin_h, 0.0, cos_h],
                            0.55,
                            1.15,
                            [
                                -sin_t * (omega * radius * 0.55),
                                0.0,
                                cos_t * (omega * radius * 0.55),
                            ],
                            1.2 + ((idx & 7) as f32) * 0.35,
                            8 + ((idx & 7) as u8),
                            true,
                        );
                        aosoa.mask_tier_b_crowd.insert(entity_id);
                    }
                    for entity_id in crowd_end..STRESS_TOTAL_ENTITIES {
                        let idx = entity_id - crowd_end;
                        let hash = idx.wrapping_mul(747_796_405).wrapping_add(2_891_336_453);
                        let ux = ((hash & 0xFFFF) as f32) * (1.0 / 65535.0) - 0.5;
                        let uz = (((hash >> 16) & 0xFFFF) as f32) * (1.0 / 65535.0) - 0.5;
                        aosoa.spawn_entity_at(
                            entity_id,
                            [ux * 170.0, 2.0 + ((idx % 24) as f32) * 0.9, uz * 170.0],
                            [0.0, 0.0, 0.0, 1.0],
                            0.42,
                            1.25,
                            [
                                (uz * 14.0).clamp(-8.0, 8.0),
                                3.0 + ((idx & 7) as f32),
                                (-ux * 14.0).clamp(-8.0, 8.0),
                            ],
                            2.5 + ((idx & 3) as f32) * 0.8,
                            16 + ((idx % 15) as u8),
                            true,
                        );
                        aosoa.mask_tier_b_ballistic.insert(entity_id);
                    }
                    self.acoustics.seed_scene_emitters(
                        &self.physics,
                        aosoa,
                        self.camera.curr_pos,
                        audio_outbox,
                    );
                } else {
                    self.physics.init_static_scene_with_capacity(
                        base_scene,
                        (config.body_capacity as usize).max(16),
                    );
                    self.physics.init_dynamic_body_pool(
                        config.body_capacity,
                        &tables.shapes[..shape_count],
                    );
                    if has_gravity {
                        self.physics.set_gravity(config.gravity);
                    }
                    self.entities = Some(EntityRegistry::boxed_with_pool(config.body_capacity));
                }
            }

            GAME_WORLD_MODE_EMPTY => {
                self.physics.init_static_scene_with_capacity(
                    base_scene,
                    (config.body_capacity as usize).max(16),
                );
                self.physics
                    .init_dynamic_body_pool(config.body_capacity, &tables.shapes[..shape_count]);
                if has_gravity {
                    self.physics.set_gravity(config.gravity);
                }
                self.entities = Some(EntityRegistry::boxed_with_pool(config.body_capacity));
                let has_anim_cohort = config.anim_cohort_count > 0
                    || tables.cohorts[..cohort_count]
                        .iter()
                        .any(|c| (c.flags & COHORT_FLAG_ANIMATED) != 0);
                if has_anim_cohort {
                    let anim = AnimWorld::boxed_initialized(
                        config.anim_chunk_base,
                        config.anim_cohort_first,
                        config.anim_cohort_count,
                    );
                    anim.write_header(anim_header, 0, 0);
                    self.anim = Some(anim);
                }
                if (config.flags & WORLD_FLAG_NAV_ENABLED) != 0
                    || nav_queue.as_ref().is_some_and(|q| !q.is_empty())
                {
                    let mut nav = NavWorld::boxed_new();
                    nav.grid.bake_static(self.physics.static_scene_mut());
                    self.nav = Some(nav);
                }
            }

            GAME_WORLD_MODE_SLICE => {
                #[cfg(feature = "vertical-slice")]
                {
                    let slice_scene = crate::slice::level::build_slice_static_scene();
                    self.physics.init_static_scene_with_capacity(
                        &slice_scene,
                        (config.body_capacity as usize).max(32),
                    );
                    self.physics.init_dynamic_body_pool(
                        config.body_capacity,
                        &tables.shapes[..shape_count],
                    );
                    let mut nav = NavWorld::boxed_new();
                    let mut ai = AiWorld::boxed_with_budget(self.ai_budget, self.seed);
                    let mut reg = EntityRegistry::boxed_with_pool(config.body_capacity);
                    reg.reserve_prefix(12_000);
                    self.camera.prev_pos =
                        Vec3::from_array(crate::slice::level::SLICE_PLAYER_SPAWN);
                    self.camera.curr_pos = self.camera.prev_pos;
                    self.camera.yaw_rad = 0.0;
                    self.camera.prev_yaw_rad = 0.0;
                    self.camera.pitch_rad = 0.0;
                    self.camera.prev_pitch_rad = 0.0;
                    self.world_flags |=
                        WORLD_FLAG_BUILTIN_SLICE | WORLD_FLAG_NAV_ENABLED | WORLD_FLAG_AI_ENABLED;

                    let slice_world = SliceWorld::boxed_new(
                        self.difficulty,
                        self.seed,
                        aosoa,
                        &mut self.physics,
                        &mut self.acoustics,
                        Some(&mut nav),
                        Some(&mut ai),
                        audio_outbox,
                        self.camera.curr_pos,
                    );
                    slice_world.publish(aosoa, slice_header, ui_state);
                    self.entities = Some(reg);
                    self.nav = Some(nav);
                    self.ai = Some(ai);
                    self.slice = Some(slice_world);
                }
                #[cfg(not(feature = "vertical-slice"))]
                {
                    self.physics.init_static_scene_with_capacity(
                        base_scene,
                        (config.body_capacity as usize).max(16),
                    );
                    self.physics.init_dynamic_body_pool(
                        config.body_capacity,
                        &tables.shapes[..shape_count],
                    );
                    if has_gravity {
                        self.physics.set_gravity(config.gravity);
                    }
                    self.entities = Some(EntityRegistry::boxed_with_pool(config.body_capacity));
                }
            }

            GAME_WORLD_MODE_HORDE => {
                let body_cap = config.body_capacity.min(256);
                self.physics
                    .init_static_scene_with_capacity(base_scene, (body_cap as usize).max(16));
                self.physics
                    .init_dynamic_body_pool(body_cap, &tables.shapes[..shape_count]);
                if has_gravity {
                    self.physics.set_gravity(config.gravity);
                }
                let chunk_base = if config.anim_chunk_base != 0 {
                    config.anim_chunk_base
                } else {
                    (body_cap + 3) >> 2
                };
                let first_c = if config.anim_cohort_count > 0 {
                    config.anim_cohort_first
                } else {
                    crate::anim::HORDE_ANIM_COHORT_FIRST
                };
                let count_c = if config.anim_cohort_count > 0 {
                    config.anim_cohort_count
                } else {
                    crate::anim::HORDE_ANIM_COHORT_COUNT
                };
                let mut anim = AnimWorld::boxed_initialized(chunk_base, first_c, count_c);
                let mut nav = if (config.flags & WORLD_FLAG_NAV_ENABLED) != 0
                    || nav_queue.as_ref().is_some_and(|q| !q.is_empty())
                {
                    let mut n = NavWorld::boxed_new();
                    n.grid.bake_static(self.physics.static_scene_mut());
                    Some(n)
                } else {
                    None
                };
                let crowd_count = crate::anim::init_horde_world(
                    config,
                    &tables.cohorts[..cohort_count],
                    aosoa,
                    &mut anim,
                    nav.as_deref_mut(),
                    self.physics.static_scene_mut(),
                );
                let mut reg = EntityRegistry::boxed_with_pool(body_cap);
                reg.reserve_prefix((chunk_base * 4 + crowd_count) as usize);
                anim.write_header(anim_header, 0, 0);
                self.entities = Some(reg);
                self.nav = nav;
                self.anim = Some(anim);
            }

            _ => {
                self.physics.init_static_scene_with_capacity(
                    base_scene,
                    (config.body_capacity as usize).max(16),
                );
                self.physics
                    .init_dynamic_body_pool(config.body_capacity, &tables.shapes[..shape_count]);
                self.entities = Some(EntityRegistry::boxed_with_pool(config.body_capacity));
            }
        }

        if let Some(queue) = nav_queue {
            if !queue.is_empty() {
                let mut nav = self.nav.take().unwrap_or_else(NavWorld::boxed_new);
                nav.grid.bake_static(self.physics.static_scene_mut());
                nav.apply_queue(queue, self.physics.static_scene_mut(), aosoa);
                self.nav = Some(nav);
            }
        }

        // Explicit Wasm headroom guard (reserve ~10 MiB for `.bss` + stack on default 32 MiB slab).
        let linear_cap_bytes = wasm_memory_pages.max(16).saturating_mul(65_536);
        let reserve_bytes = if config.heap_reserve_mib > 0 {
            (config.heap_reserve_mib as u32).saturating_mul(1024 * 1024)
        } else {
            10 * 1024 * 1024
        };
        let heap_budget = linear_cap_bytes.saturating_sub(reserve_bytes.min(linear_cap_bytes));

        let mut oom_mask = 0u32;
        if (config.flags & WORLD_FLAG_AI_ENABLED) != 0 && self.ai.is_none() {
            if self
                .estimated_heap_bytes()
                .saturating_add(core::mem::size_of::<AiWorld>() as u32)
                <= heap_budget
            {
                self.ai = Some(AiWorld::boxed_with_budget(self.ai_budget, self.seed));
            } else {
                oom_mask |= SIM_OOM_AI;
            }
        }
        if ((config.flags & WORLD_FLAG_DEBUG_DRAW_ENABLED) != 0 || self.debug_draw_mask != 0)
            && self.debug_draw.is_none()
        {
            if self
                .estimated_heap_bytes()
                .saturating_add(core::mem::size_of::<DebugDrawBuffer>() as u32)
                <= heap_budget
            {
                let mut dbg = alloc_boxed_debug_draw();
                dbg.begin_frame(self.debug_draw_mask, 0, 0);
                self.debug_draw = Some(dbg);
            } else {
                oom_mask |= SIM_OOM_DEBUG_DRAW;
            }
        }
        if (config.flags & WORLD_FLAG_HIERARCHY_ENABLED) != 0 && self.hierarchy.is_none() {
            if self
                .estimated_heap_bytes()
                .saturating_add(core::mem::size_of::<TransformHierarchy>() as u32)
                <= heap_budget
            {
                self.hierarchy = Some(TransformHierarchy::boxed_new());
            } else {
                oom_mask |= SIM_OOM_HIERARCHY;
            }
        }
        if (config.flags & WORLD_FLAG_POLISH_ENABLED) != 0 && self.polish.is_none() {
            if self
                .estimated_heap_bytes()
                .saturating_add(core::mem::size_of::<PolishWorld>() as u32)
                <= heap_budget
            {
                let mut pw = alloc_default_polish_world(self.camera.fov_y_rad);
                if config.polish_vram_budget_kib > 0 {
                    pw.residency.set_vram_budget_bytes(
                        (config.polish_vram_budget_kib as u64).saturating_mul(1024),
                    );
                }
                if config.polish_max_in_flight > 0 {
                    pw.residency
                        .set_max_in_flight_uploads(config.polish_max_in_flight as u32);
                }
                if config.polish_target_frame_us > 0 {
                    pw.governor
                        .set_target_frame_us(config.polish_target_frame_us);
                    pw.telemetry
                        .set_target_frame_us(config.polish_target_frame_us);
                }
                self.polish = Some(pw);
            } else {
                oom_mask |= SIM_OOM_POLISH;
            }
        }
        self.last_oom_mask = oom_mask;

        self.last_listener_pos = self.camera.curr_pos;
        self.last_listener_rot = self.camera.orientation();
        self.write_idle_render_header(
            render_header,
            render_instances,
            render_buckets,
            None,
            aosoa,
            wasm_memory_pages,
        );
    }

    fn write_idle_render_header(
        &self,
        render_header: &mut RenderFrameHeader,
        render_instances: &[RenderInstanceRecord; RENDER_MAX_INSTANCES],
        render_buckets: &[RenderBucketDescriptor; RENDER_MAX_BUCKETS],
        render_entity_meta: Option<&[u32; RENDER_MAX_INSTANCES]>,
        aosoa: &AoSoAWorld,
        wasm_memory_pages: u32,
    ) {
        let cam_pos = self.camera.curr_pos;
        let cam_rot = self.camera.orientation();
        #[cfg(target_arch = "wasm32")]
        let (instance_byte_offset, bucket_byte_offset, entity_meta_byte_offset) = (
            render_instances.as_ptr() as usize as u32,
            render_buckets.as_ptr() as usize as u32,
            render_entity_meta.map_or(0, |m| m.as_ptr() as usize as u32),
        );
        #[cfg(not(target_arch = "wasm32"))]
        let (instance_byte_offset, bucket_byte_offset, entity_meta_byte_offset) = (
            (render_instances.as_ptr() as usize & (u32::MAX as usize)) as u32,
            (render_buckets.as_ptr() as usize & (u32::MAX as usize)) as u32,
            render_entity_meta.map_or(0, |m| (m.as_ptr() as usize & (u32::MAX as usize)) as u32),
        );
        let _ = wasm_memory_pages;

        let mut flags = 0u32;
        if self.physics.static_scene().ground_axes()[1] == 1 {
            flags |= RENDER_FRAME_FLAG_DIM2;
        }
        #[cfg(all(target_arch = "wasm32", target_feature = "relaxed-simd"))]
        {
            flags |= RENDER_FRAME_FLAG_RELAXED_SIMD;
        }
        #[cfg(feature = "deterministic")]
        {
            flags |= RENDER_FRAME_FLAG_DETERMINISTIC;
        }
        if self.polish.is_some() {
            flags |= RENDER_FRAME_FLAG_POLISH_ACTIVE;
        }

        render_header.magic = RENDER_FRAME_MAGIC;
        render_header.abi_version = GERRY_ABI_VERSION;
        render_header.frame_epoch = self.frame_count;
        render_header.sim_tick = self.tick_count;
        render_header.visible_instance_count = 0;
        render_header.active_bucket_count = 0;
        render_header.total_entity_count = self
            .entities
            .as_ref()
            .map(|e| e.live_count())
            .filter(|&n| n > 0)
            .unwrap_or_else(|| aosoa.mask_renderable.len());
        render_header.frame_flags = flags;
        render_header.instance_byte_offset = instance_byte_offset;
        render_header.bucket_byte_offset = bucket_byte_offset;
        render_header.entity_meta_byte_offset = entity_meta_byte_offset;
        render_header.interp_alpha = 0.0;
        render_header.camera_origin_and_far =
            [cam_pos.x, cam_pos.y, cam_pos.z, self.camera.far_plane];
        render_header.camera_rot_quat = cam_rot.to_array();
        render_header.state_hash_lo = 0;
        render_header.state_hash_hi = 0;
        render_header.camera_fov_y_rad = self.camera.fov_y_rad;
        render_header.camera_aspect = self.camera.aspect_ratio;
        render_header.camera_near = self.camera.near_plane;
        render_header.subpixel_culled_count = 0;
        render_header.cull_duration_us_q8 = 0;
        render_header.physics_awake_count = self.physics.awake_body_count();
        render_header._reserved = [0; 4];
    }

    /// Restarts the active Vertical Slice encounter cleanly with zero extra `.bss` bloat.
    #[cfg(feature = "vertical-slice")]
    #[allow(clippy::too_many_arguments)]
    pub fn restart_slice(
        &mut self,
        aosoa: &mut AoSoAWorld,
        arena: &mut FrameBumpArena,
        audio_outbox: &mut [AudioCommandPacket; AUDIO_WASM_INBOX_CAPACITY],
        slice_header: &mut SliceStateHeader,
        ui_state: &mut GameUiStateBuffer,
        event_buf: &mut GameEventBuffer,
    ) {
        self.slice = None;
        self.nav = None;
        self.ai = None;
        self.entities = None;
        aosoa.clear();
        arena.reset();
        self.acoustics.reset();
        self.acoustics.begin_frame_outbox();
        self.accumulator_s = 0.0;
        self.tick_count = 0;
        self.frame_count = 0;
        self.pending_pressed_latch = 0;
        self.pending_slice_restart = false;
        self.locked_cull_pose = None;
        if let Some(p) = self.polish.as_deref_mut() {
            p.lod_state.reset();
            p.cull_policy.lock_cull = false;
            p.bucket_lod_tier.fill(255);
        }
        reset_event_buffer_frame(event_buf, 0);

        let slice_scene = crate::slice::level::build_slice_static_scene();
        self.physics
            .init_static_scene_with_capacity(&slice_scene, 32);
        let sc = self.dynamic_shape_count.min(GAME_MAX_DYNAMIC_SHAPES);
        self.physics
            .init_dynamic_body_pool(32, &self.dynamic_shapes[..sc]);

        let mut nav = NavWorld::boxed_new();
        let mut ai = AiWorld::boxed_with_budget(self.ai_budget, self.seed);
        let mut reg = EntityRegistry::boxed_with_pool(32);
        reg.reserve_prefix(12_000);
        self.camera.prev_pos = Vec3::from_array(crate::slice::level::SLICE_PLAYER_SPAWN);
        self.camera.curr_pos = self.camera.prev_pos;
        self.camera.yaw_rad = 0.0;
        self.camera.prev_yaw_rad = 0.0;
        self.camera.pitch_rad = 0.0;
        self.camera.prev_pitch_rad = 0.0;
        self.camera.external_quat = None;
        self.mode = GAME_WORLD_MODE_SLICE;

        let slice_world = SliceWorld::boxed_new(
            self.difficulty,
            self.seed,
            aosoa,
            &mut self.physics,
            &mut self.acoustics,
            Some(&mut nav),
            Some(&mut ai),
            audio_outbox,
            self.camera.curr_pos,
        );
        slice_world.publish(aosoa, slice_header, ui_state);
        self.entities = Some(reg);
        self.nav = Some(nav);
        self.ai = Some(ai);
        self.slice = Some(slice_world);
    }

    /// Headlessly executes `n` fixed 60 Hz ticks (used by `sim_step_ticks` for deterministic
    /// replay tests without triggering relaxed-SIMD presentation culling).
    #[allow(clippy::too_many_arguments)]
    pub fn step_ticks_configured(
        &mut self,
        ticks: u32,
        input: &mut InputFrameState,
        aosoa: &mut AoSoAWorld,
        arena: &mut FrameBumpArena,
        audio_outbox: &mut [AudioCommandPacket; AUDIO_WASM_INBOX_CAPACITY],
        mut api: ApiRuntimeBuffers<'_>,
    ) -> u32 {
        arena.reset();
        self.acoustics.begin_frame_outbox();
        let frame_epoch = api.cmd_buf.header.frame_epoch;
        reset_event_buffer_frame(api.event_buf, frame_epoch);

        let pressed = input.buttons_pressed_latch;
        self.pending_pressed_latch |= pressed;
        input.buttons_pressed_latch = 0;
        input.buttons_released_latch = 0;

        let dx_px = input.mouse_dx_px();
        let dy_px = input.mouse_dy_px();
        input.mouse_dx_accum = 0;
        input.mouse_dy_accum = 0;
        input.wheel_accum = 0;
        if (self.world_flags & WORLD_FLAG_BUILTIN_PLAYER) != 0
            && self.camera.external_quat.is_none()
        {
            self.camera.apply_mouse_look(dx_px, dy_px);
        }

        let lx = input.gamepad_axis_f32(GAMEPAD_AXIS_LEFT_X);
        let ly = input.gamepad_axis_f32(GAMEPAD_AXIS_LEFT_Y);
        let rx = input.gamepad_axis_f32(GAMEPAD_AXIS_RIGHT_X);
        let ry = input.gamepad_axis_f32(GAMEPAD_AXIS_RIGHT_Y);

        for i in 0..ticks {
            arena.reset();
            if i == 0 {
                let outcome = drain_and_apply_commands_with_polish(
                    api.cmd_buf,
                    Some(api.event_buf),
                    self.entities.as_deref_mut(),
                    aosoa,
                    &mut self.physics,
                    &mut self.acoustics,
                    &mut self.nav,
                    &mut self.ai,
                    self.ai_budget,
                    self.seed,
                    &self.cohort_ai_words,
                    self.anim.as_deref_mut(),
                    &mut self.hierarchy,
                    &mut self.polish,
                    &mut self.locked_cull_pose,
                    &mut self.debug_draw_mask,
                    #[cfg(feature = "vertical-slice")]
                    self.slice.as_deref_mut(),
                    &mut self.camera,
                    &mut self.world_flags,
                    &self.dynamic_shapes,
                    self.dynamic_shape_count,
                    audio_outbox,
                    self.tick_count,
                    &mut self.pending_slice_restart,
                );
                self.last_command_dropped =
                    self.last_command_dropped.saturating_add(outcome.dropped);
                if outcome.invalid_header {
                    self.last_command_invalid = true;
                }
                #[cfg(feature = "vertical-slice")]
                if self.pending_slice_restart {
                    self.restart_slice(
                        aosoa,
                        arena,
                        audio_outbox,
                        api.slice_header,
                        api.ui_state,
                        api.event_buf,
                    );
                }
                #[cfg(not(feature = "vertical-slice"))]
                {
                    self.pending_slice_restart = false;
                }
            }
            self.step_fixed_60hz_tick_with_api(
                input,
                lx,
                ly,
                rx,
                ry,
                0,
                aosoa,
                arena,
                audio_outbox,
                Some(&mut api),
            );
        }
        self.tick_count
    }

    /// Advances a configured frame using full Gameplay/Anim/Slice ABI buffers.
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn step_frame_with_api(
        &mut self,
        dt_seconds: f32,
        input: &mut InputFrameState,
        aosoa: &mut AoSoAWorld,
        arena: &mut FrameBumpArena,
        render_header: &mut RenderFrameHeader,
        render_instances: &mut [RenderInstanceRecord; RENDER_MAX_INSTANCES],
        render_buckets: &mut [RenderBucketDescriptor; RENDER_MAX_BUCKETS],
        render_entity_meta: Option<&mut [u32; RENDER_MAX_INSTANCES]>,
        audio_outbox: &mut [AudioCommandPacket; AUDIO_WASM_INBOX_CAPACITY],
        wasm_memory_pages: u32,
        preserve_outbox: bool,
        api: ApiRuntimeBuffers<'_>,
    ) -> u32 {
        self.step_frame_internal(
            dt_seconds,
            input,
            aosoa,
            arena,
            render_header,
            render_instances,
            render_buckets,
            render_entity_meta,
            audio_outbox,
            wasm_memory_pages,
            preserve_outbox,
            Some(api),
        )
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
        self.init_world_with_scene_and_meta(
            scene,
            pending_projection,
            nav_queue,
            aosoa,
            arena,
            render_header,
            render_instances,
            render_buckets,
            None,
            audio_outbox,
            wasm_memory_pages,
        );
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) fn init_world_with_scene_and_meta(
        &mut self,
        scene: &StaticScene,
        pending_projection: Option<CameraProjection>,
        nav_queue: Option<&mut NavCmdQueue>,
        aosoa: &mut AoSoAWorld,
        arena: &mut FrameBumpArena,
        render_header: &mut RenderFrameHeader,
        render_instances: &mut [RenderInstanceRecord; RENDER_MAX_INSTANCES],
        render_buckets: &mut [RenderBucketDescriptor; RENDER_MAX_BUCKETS],
        render_entity_meta: Option<&mut [u32; RENDER_MAX_INSTANCES]>,
        audio_outbox: &mut [AudioCommandPacket; AUDIO_WASM_INBOX_CAPACITY],
        wasm_memory_pages: u32,
    ) {
        self.nav = None;
        self.ai = None;
        self.debug_draw = None;
        self.debug_draw_mask = 0;
        self.ai_budget = AiBudgetConfig::balanced();
        self.cohort_ai_words.fill(0);
        self.entities = None;
        self.anim = None;
        self.hierarchy = None;
        self.polish = None;
        self.locked_cull_pose = None;
        self.frustum_pad = 3.5;
        self.fixed_dt_f64 = FIXED_DT_F64;
        self.fixed_dt_f32 = FIXED_DT_F32;
        self.max_substeps = MAX_SIM_STEPS_PER_FRAME;
        self.last_cull_duration_us_q8 = 0;
        self.last_command_dropped = 0;
        self.last_command_invalid = false;
        self.last_oom_mask = 0;
        #[cfg(feature = "vertical-slice")]
        {
            self.slice = None;
        }
        self.mode = GAME_WORLD_MODE_STRESS;
        self.world_flags =
            WORLD_FLAG_STRESS_DEMO | WORLD_FLAG_BUILTIN_PLAYER | WORLD_FLAG_BUILTIN_FIRE;
        self.seed = 1;
        self.difficulty = 1;
        self.dynamic_shape_count = 0;
        self.pending_slice_restart = false;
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
            render_entity_meta,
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
            None,
            audio_outbox,
            wasm_memory_pages,
            false,
            None,
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) fn step_frame_with_meta(
        &mut self,
        dt_seconds: f32,
        input: &mut InputFrameState,
        aosoa: &mut AoSoAWorld,
        arena: &mut FrameBumpArena,
        render_header: &mut RenderFrameHeader,
        render_instances: &mut [RenderInstanceRecord; RENDER_MAX_INSTANCES],
        render_buckets: &mut [RenderBucketDescriptor; RENDER_MAX_BUCKETS],
        render_entity_meta: Option<&mut [u32; RENDER_MAX_INSTANCES]>,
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
            render_entity_meta,
            audio_outbox,
            wasm_memory_pages,
            false,
            None,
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
        render_entity_meta: Option<&mut [u32; RENDER_MAX_INSTANCES]>,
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
            render_entity_meta,
            audio_outbox,
            wasm_memory_pages,
            true,
            None,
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
        render_entity_meta: Option<&mut [u32; RENDER_MAX_INSTANCES]>,
        audio_outbox: &mut [AudioCommandPacket; AUDIO_WASM_INBOX_CAPACITY],
        wasm_memory_pages: u32,
        preserve_outbox: bool,
        mut api_opt: Option<ApiRuntimeBuffers<'_>>,
    ) -> u32 {
        arena.reset();
        if !preserve_outbox {
            self.acoustics.begin_frame_outbox();
        }

        // Record deterministic `frame_dt_bits` for replay diagnostics and drain command ring in FIFO order.
        if let Some(ref mut api) = api_opt {
            let epoch = api.cmd_buf.header.frame_epoch;
            if dt_seconds.is_finite() && dt_seconds >= 0.0 {
                api.cmd_buf.header.frame_dt_bits = dt_seconds.to_bits();
            }
            reset_event_buffer_frame(api.event_buf, epoch);
            let outcome = drain_and_apply_commands_with_polish(
                api.cmd_buf,
                Some(api.event_buf),
                self.entities.as_deref_mut(),
                aosoa,
                &mut self.physics,
                &mut self.acoustics,
                &mut self.nav,
                &mut self.ai,
                self.ai_budget,
                self.seed,
                &self.cohort_ai_words,
                self.anim.as_deref_mut(),
                &mut self.hierarchy,
                &mut self.polish,
                &mut self.locked_cull_pose,
                &mut self.debug_draw_mask,
                #[cfg(feature = "vertical-slice")]
                self.slice.as_deref_mut(),
                &mut self.camera,
                &mut self.world_flags,
                &self.dynamic_shapes,
                self.dynamic_shape_count,
                audio_outbox,
                self.tick_count,
                &mut self.pending_slice_restart,
            );
            self.last_command_dropped = self.last_command_dropped.saturating_add(outcome.dropped);
            if outcome.invalid_header {
                self.last_command_invalid = true;
            }
            #[cfg(feature = "vertical-slice")]
            if self.pending_slice_restart {
                self.restart_slice(
                    aosoa,
                    arena,
                    audio_outbox,
                    api.slice_header,
                    api.ui_state,
                    api.event_buf,
                );
            }
            #[cfg(not(feature = "vertical-slice"))]
            {
                self.pending_slice_restart = false;
            }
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

        if (self.world_flags & WORLD_FLAG_BUILTIN_PLAYER) != 0
            && self.camera.external_quat.is_none()
        {
            self.camera.apply_mouse_look(dx_px, dy_px);
        }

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

        // 2. Glenn Fiedler Fixed-Timestep Accumulator Loop (`DT_FIXED = 1/60 s` or configured rate)
        self.accumulator_s += safe_dt;
        let mut steps_taken = 0u32;
        let step_dt_f64 = self.fixed_dt_f64;
        let max_steps = self.max_substeps.max(1);

        while self.accumulator_s >= step_dt_f64 && steps_taken < max_steps {
            if steps_taken == 0 {
                // Reserve `outbox[base..base+2]` for `SET_LISTENER_POS`/`SET_LISTENER_ROT` ahead
                // of any tick-emitted `PLAY_VOICE` / `STOP_VOICE` events.
                self.acoustics.reserve_listener_slots(audio_outbox);
            }
            self.step_fixed_60hz_tick_with_api(
                input,
                lx,
                ly,
                rx,
                ry,
                steps_taken,
                aosoa,
                arena,
                audio_outbox,
                api_opt.as_mut(),
            );
            self.accumulator_s -= step_dt_f64;
            steps_taken += 1;
        }
        if steps_taken == max_steps && self.accumulator_s >= step_dt_f64 {
            // Drop excess lag residual beyond max substeps cleanly to `0.0` (avoids float `%`
            // leaving `FIXED_DT - 1e-17` and spiking `interp_alpha` to `0.999999`).
            self.accumulator_s = 0.0;
        }

        // Flush any remaining zero-tick voice stop events (e.g. dt==0 StopVoice tests)
        if steps_taken == 0 {
            if let Some(h) = self.hierarchy.as_mut() {
                if h.dirty {
                    h.propagate(aosoa, arena, true);
                }
            }
            flush_collision_and_voice_events(
                &mut self.physics,
                &mut self.acoustics,
                self.entities.as_deref(),
                &mut self.col_events_scratch,
                &mut self.ended_voices_scratch,
                api_opt.as_mut().map(|a| &mut *a.event_buf),
                self.tick_count,
            );
        }

        self.frame_count = self.frame_count.wrapping_add(1);
        if steps_taken == 0 {
            let epoch = self.frame_count;
            self.sync_debug_draw_frame(aosoa, epoch, false);
        }
        let interp_alpha = ((self.accumulator_s / step_dt_f64) as f32).clamp(0.0, 0.999_999);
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

        // 3. Presentation Pass: SIMD 6-Plane Frustum Cull + Lazy `nlerp` + Bucket Compaction (+ VAT/Hero)
        let anim_hdr_opt = api_opt.map(|a| a.anim_header);
        self.publish_render_frame_with_anim(
            interp_alpha,
            aosoa,
            arena,
            render_header,
            render_instances,
            render_buckets,
            render_entity_meta,
            anim_hdr_opt,
            wasm_memory_pages,
        );

        self.acoustics.outbox_len()
    }

    #[allow(clippy::too_many_arguments)]
    fn step_fixed_60hz_tick_with_api(
        &mut self,
        input: &InputFrameState,
        lx: f32,
        ly: f32,
        rx: f32,
        ry: f32,
        substep_index: u32,
        aosoa: &mut AoSoAWorld,
        arena: &mut FrameBumpArena,
        audio_outbox: &mut [AudioCommandPacket; AUDIO_WASM_INBOX_CAPACITY],
        mut api_opt: Option<&mut ApiRuntimeBuffers<'_>>,
    ) {
        self.tick_count = self.tick_count.wrapping_add(1);
        let held_mask = input.buttons_held;

        // A. Fixed-timestep gamepad stick look + built-in camera locomotion (gated by flags!)
        let step_dt = self.fixed_dt_f32;
        let builtin_player = (self.world_flags & WORLD_FLAG_BUILTIN_PLAYER) != 0
            && self.camera.external_quat.is_none();
        if builtin_player {
            self.camera.step_fixed_stick_look(rx, ry, step_dt);
            if !self.is_slice_active() {
                self.camera
                    .step_fixed_locomotion(held_mask, lx, ly, step_dt);
            }
        }

        // B. Built-in legacy Stress fire (`WORLD_FLAG_BUILTIN_FIRE`)
        if (self.world_flags & WORLD_FLAG_BUILTIN_FIRE) != 0
            && (self.pending_pressed_latch & (1u64 << ACTION_PRIMARY_FIRE)) != 0
        {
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

        let latched = self.pending_pressed_latch;
        self.pending_pressed_latch = 0;

        // B2. Vertical Slice encounter step (`vertical-slice` only)
        #[cfg(feature = "vertical-slice")]
        if let Some(slice) = self.slice.as_mut() {
            let yaw = self.camera.yaw_rad;
            let pitch = self.camera.pitch_rad;
            let frame_epoch = self.frame_count.wrapping_add(1);
            let dbg_opt = if (self.ai.as_ref().map_or(0, |a| a.budget.debug_mask)
                | self.debug_draw_mask)
                & DEBUG_MASK_ALL
                != 0
            {
                Some(&mut **self.debug_draw.get_or_insert_with(alloc_boxed_debug_draw))
            } else {
                self.debug_draw.as_deref_mut()
            };
            if let Some(ref mut api) = api_opt {
                slice.step_tick(
                    step_dt,
                    input,
                    latched,
                    yaw,
                    pitch,
                    substep_index,
                    frame_epoch,
                    aosoa,
                    arena,
                    &mut self.physics,
                    &mut self.acoustics,
                    self.nav.as_deref_mut(),
                    self.ai.as_deref_mut(),
                    self.ai_budget,
                    audio_outbox,
                    Some(api.event_buf),
                    dbg_opt,
                    api.slice_header,
                    api.ui_state,
                );
            } else {
                let mut dummy_sh = SliceStateHeader::zeroed();
                let mut dummy_ui = GameUiStateBuffer::zeroed();
                slice.step_tick(
                    step_dt,
                    input,
                    latched,
                    yaw,
                    pitch,
                    substep_index,
                    frame_epoch,
                    aosoa,
                    arena,
                    &mut self.physics,
                    &mut self.acoustics,
                    self.nav.as_deref_mut(),
                    self.ai.as_deref_mut(),
                    self.ai_budget,
                    audio_outbox,
                    None,
                    dbg_opt,
                    &mut dummy_sh,
                    &mut dummy_ui,
                );
            }
            self.camera.prev_pos = Vec3::from_array(slice.player.prev_pos);
            self.camera.curr_pos = Vec3::from_array(slice.player.pos);
        }
        #[cfg(not(feature = "vertical-slice"))]
        {
            let _ = latched;
        }

        // C. Tier-A Full Rigid-Body Physics Step + Awake-Only Sync (`<= 2.2k` awake)
        if !self.is_slice_active() {
            if let Some(ai) = self.ai.as_ref() {
                if !ai.factions.mask_ai_active.is_empty() {
                    let use_xy = self.physics.static_scene().ground_axes()[1] == 1;
                    self.physics
                        .sync_ai_velocities(aosoa, self.entities.as_deref(), ai, use_xy);
                }
            }
        }
        self.physics.step_and_sync_awake(step_dt, aosoa);

        // D1. Optional Flow-Field Navigation & Near-Field Avoidance (`arena.mark/rewind` guaranteed!)
        //     (When SliceWorld is active, SliceWorld::step_tick drives NavWorld & AiWorld in lockstep.)
        let mut nav_active = false;
        let mut ai_has_agents = false;
        if !self.is_slice_active() {
            let focus_2d = if self.physics.static_scene().ground_axes()[1] == 1 {
                [self.camera.curr_pos.x, self.camera.curr_pos.y]
            } else {
                [self.camera.curr_pos.x, self.camera.curr_pos.z]
            };
            let (slice_cells, max_near, k_cand) = if let Some(ai) = self.ai.as_ref() {
                (
                    ai.budget.nav_slice_cells,
                    ai.budget.avoid_max_near,
                    ai.budget.avoid_k_cand,
                )
            } else {
                (0, 0, 0)
            };
            if let Some(nav) = self.nav.as_mut() {
                let run_avoidance = substep_index == 0;
                nav.set_avoid_focus(focus_2d);
                nav.step_tick_with_budget(
                    self.physics.static_scene_mut(),
                    aosoa,
                    arena,
                    self.tick_count,
                    step_dt,
                    run_avoidance,
                    Some(focus_2d),
                    slice_cells,
                    max_near,
                    k_cand,
                );
                nav_active = nav.has_active_agents();
            }

            // D1b. Generic Scalable AI Director (`AiWorld`) step
            if let Some(ai) = self.ai.as_mut() {
                let is_crowd_mode =
                    self.mode == GAME_WORLD_MODE_STRESS || self.mode == GAME_WORLD_MODE_HORDE;
                ai.auto_integrate_positions = !is_crowd_mode;
                let frame_epoch = self.frame_count.wrapping_add(1);
                let ev_opt = api_opt.as_deref_mut().map(|a| &mut *a.event_buf);
                let dbg_opt = if (ai.budget.debug_mask | self.debug_draw_mask) & DEBUG_MASK_ALL != 0
                {
                    Some(&mut **self.debug_draw.get_or_insert_with(alloc_boxed_debug_draw))
                } else {
                    self.debug_draw.as_deref_mut()
                };
                ai.step_tick(
                    self.physics.static_scene(),
                    self.nav.as_deref_mut(),
                    aosoa,
                    arena,
                    self.entities.as_deref(),
                    ev_opt,
                    dbg_opt,
                    self.camera.curr_pos.to_array(),
                    step_dt,
                    self.tick_count,
                    frame_epoch,
                );
                ai_has_agents = !ai.factions.mask_ai_active.is_empty();
            }
        }

        // D2. Tier-B Strict IEEE-754 SIMD128 Crowd & Ballistic Integration (`40k` AoSoA entities)
        if !self.is_slice_active() {
            let ai_integrates_empty = self.mode == GAME_WORLD_MODE_EMPTY && ai_has_agents;
            if ai_integrates_empty {
                // Overflow Tier-B crowd entities (`mask_tier_b_crowd \ mask_ai_active`) still
                // navigate & slide cleanly against NavGrid walls when capped (e.g. mobile preset).
                let skip_mask = self.ai.as_ref().map(|a| &a.factions.mask_ai_active);
                let nav_grid = self.nav.as_deref().map(|n| &n.grid);
                let use_xy = self.physics.static_scene().ground_axes()[1] == 1;
                step_tier_b_nav_entities_filtered_simd(aosoa, step_dt, skip_mask, nav_grid, use_xy);
            } else if nav_active || ai_has_agents {
                let nav_grid = self.nav.as_deref().map(|n| &n.grid);
                let use_xy = self.physics.static_scene().ground_axes()[1] == 1;
                step_tier_b_nav_entities_filtered_simd(aosoa, step_dt, None, nav_grid, use_xy);
            } else {
                step_tier_b_entities_simd(aosoa, step_dt);
            }
        }

        // D2b. Flat Topological Parent-Child Hierarchy Propagation (`TransformHierarchy`)
        //      Runs post Physics / Nav / AI / Tier-B and strictly pre-Culling (`prev <- curr`!).
        if let Some(h) = self.hierarchy.as_mut() {
            h.propagate(aosoa, arena, false);
        }

        // D3. Strict IEEE-754 4-Wide VAT Animation Phase Step
        if let Some(anim) = self.anim.as_mut() {
            let ev_opt = api_opt.as_mut().map(|a| &mut *a.event_buf);
            step_anim_phase_simd(anim, step_dt, self.tick_count, ev_opt);
        }

        // E. Wright-Phased 5-Ray Cross-Aperture BVH Acoustic Occlusion Tick (`<= 200` rays/tick)
        self.acoustics.step_60hz_acoustics_tick(
            self.tick_count,
            self.camera.curr_pos,
            &self.physics,
            aosoa,
            audio_outbox,
        );
        let eff_dbg = (self.ai.as_ref().map_or(0, |a| a.budget.debug_mask) | self.debug_draw_mask)
            & DEBUG_MASK_ALL;
        if eff_dbg != 0 && (self.ai.is_none() || (eff_dbg & DEBUG_MASK_NOISE) != 0) {
            let frame_epoch = self.frame_count.wrapping_add(1);
            self.sync_debug_draw_frame(aosoa, frame_epoch, self.ai.is_some());
        }

        // F. Zero-alloc Physics Collision + Ended Voice Event Emission
        flush_collision_and_voice_events(
            &mut self.physics,
            &mut self.acoustics,
            self.entities.as_deref(),
            &mut self.col_events_scratch,
            &mut self.ended_voices_scratch,
            api_opt.map(|a| &mut *a.event_buf),
            self.tick_count,
        );
    }

    #[allow(clippy::too_many_arguments)]
    fn publish_render_frame(
        &mut self,
        interp_alpha: f32,
        aosoa: &AoSoAWorld,
        arena: &mut FrameBumpArena,
        render_header: &mut RenderFrameHeader,
        render_instances: &mut [RenderInstanceRecord; RENDER_MAX_INSTANCES],
        render_buckets: &mut [RenderBucketDescriptor; RENDER_MAX_BUCKETS],
        render_entity_meta: Option<&mut [u32; RENDER_MAX_INSTANCES]>,
        wasm_memory_pages: u32,
    ) {
        self.publish_render_frame_with_anim(
            interp_alpha,
            aosoa,
            arena,
            render_header,
            render_instances,
            render_buckets,
            render_entity_meta,
            None,
            wasm_memory_pages,
        );
    }

    #[allow(clippy::too_many_arguments)]
    fn publish_render_frame_with_anim(
        &mut self,
        interp_alpha: f32,
        aosoa: &AoSoAWorld,
        arena: &mut FrameBumpArena,
        render_header: &mut RenderFrameHeader,
        render_instances: &mut [RenderInstanceRecord; RENDER_MAX_INSTANCES],
        render_buckets: &mut [RenderBucketDescriptor; RENDER_MAX_BUCKETS],
        mut render_entity_meta: Option<&mut [u32; RENDER_MAX_INSTANCES]>,
        anim_header: Option<&mut RenderAnimHeader>,
        wasm_memory_pages: u32,
    ) {
        let cam_pos = self.camera.interpolated_pos(interp_alpha);
        let cam_rot = self.camera.interpolated_orientation(interp_alpha);
        let (cull_pos, cull_rot) = if self
            .polish
            .as_ref()
            .is_some_and(|p| p.cull_policy.lock_cull)
        {
            *self.locked_cull_pose.get_or_insert((cam_pos, cam_rot))
        } else {
            (cam_pos, cam_rot)
        };
        // `3.5m` (or configured `frustum_pad`) retains near-frustum off-screen shadow casters
        let frustum = FrustumPlanes::from_camera(
            cull_pos,
            cull_rot,
            self.camera.fov_y_rad,
            self.camera.aspect_ratio,
            self.camera.near_plane,
            self.camera.far_plane,
            self.frustum_pad,
        );

        #[cfg(not(target_arch = "wasm32"))]
        let cull_t0 = std::time::Instant::now();
        let (visible_count, bucket_count) = cull_and_compact_visible_instances_full(
            aosoa,
            &frustum,
            interp_alpha,
            cull_pos.to_array(),
            arena,
            render_instances,
            render_buckets,
            render_entity_meta.as_deref_mut(),
            self.anim.as_deref_mut(),
            anim_header,
            self.entities.as_deref(),
            self.polish.as_deref_mut(),
        );
        #[cfg(not(target_arch = "wasm32"))]
        let cull_duration_us_q8 = {
            let ns = cull_t0.elapsed().as_nanos();
            ((ns * 256) / 1000).min(u32::MAX as u128) as u32
        };
        #[cfg(target_arch = "wasm32")]
        let cull_duration_us_q8 = (visible_count >> 4).max(1);
        self.last_cull_duration_us_q8 = cull_duration_us_q8;

        #[cfg(target_arch = "wasm32")]
        let (instance_byte_offset, bucket_byte_offset, entity_meta_byte_offset) = (
            render_instances.as_ptr() as usize as u32,
            render_buckets.as_ptr() as usize as u32,
            render_entity_meta
                .as_deref()
                .map_or(0, |m| m.as_ptr() as usize as u32),
        );
        // On 64-bit native hosts (tests/benches), these 32-bit Wasm linear-memory offsets are
        // intentionally truncated; native callers access the static slices directly.
        #[cfg(not(target_arch = "wasm32"))]
        let (instance_byte_offset, bucket_byte_offset, entity_meta_byte_offset) = (
            (render_instances.as_ptr() as usize & (u32::MAX as usize)) as u32,
            (render_buckets.as_ptr() as usize & (u32::MAX as usize)) as u32,
            render_entity_meta
                .as_deref()
                .map_or(0, |m| (m.as_ptr() as usize & (u32::MAX as usize)) as u32),
        );
        let _ = wasm_memory_pages;

        let mut frame_flags = 0u32;
        if self.physics.static_scene().ground_axes()[1] == 1 {
            frame_flags |= RENDER_FRAME_FLAG_DIM2;
        }
        #[cfg(all(target_arch = "wasm32", target_feature = "relaxed-simd"))]
        {
            frame_flags |= RENDER_FRAME_FLAG_RELAXED_SIMD;
        }
        if self
            .polish
            .as_ref()
            .is_some_and(|p| p.cull_policy.lock_cull)
        {
            frame_flags |= RENDER_FRAME_FLAG_CULL_LOCKED;
        }
        if self.polish.is_some() {
            frame_flags |= RENDER_FRAME_FLAG_POLISH_ACTIVE;
        }
        #[cfg(feature = "deterministic")]
        {
            frame_flags |= RENDER_FRAME_FLAG_DETERMINISTIC;
        }

        let (state_hash_lo, state_hash_hi) = if (self.world_flags & WORLD_FLAG_DETERMINISTIC) != 0
            || self.mode != GAME_WORLD_MODE_STRESS
        {
            let h = self.compute_state_hash(aosoa);
            frame_flags |= RENDER_FRAME_FLAG_HASH_VALID;
            (h as u32, (h >> 32) as u32)
        } else {
            (0, 0)
        };

        render_header.magic = RENDER_FRAME_MAGIC;
        render_header.abi_version = GERRY_ABI_VERSION;
        render_header.frame_epoch = self.frame_count;
        render_header.sim_tick = self.tick_count;
        render_header.visible_instance_count = visible_count;
        render_header.active_bucket_count = bucket_count;
        render_header.total_entity_count = self
            .entities
            .as_ref()
            .map(|e| e.live_count())
            .filter(|&n| n > 0)
            .unwrap_or_else(|| aosoa.mask_renderable.len());
        render_header.frame_flags = frame_flags;
        render_header.instance_byte_offset = instance_byte_offset;
        render_header.bucket_byte_offset = bucket_byte_offset;
        render_header.entity_meta_byte_offset = entity_meta_byte_offset;
        render_header.interp_alpha = interp_alpha;
        // NOTE (Infinite-Far Contract): `camera_origin_and_far[3]` exposes `self.camera.far_plane`
        // verbatim — including `+f32::INFINITY` when an infinite reversed-Z projection is set via
        // `sim_set_camera_projection`. Standard-Z renderers consuming this field must guard/clamp
        // non-finite values or use an infinite reversed-Z projection matrix.
        render_header.camera_origin_and_far =
            [cam_pos.x, cam_pos.y, cam_pos.z, self.camera.far_plane];
        render_header.camera_rot_quat = cam_rot.to_array();
        render_header.state_hash_lo = state_hash_lo;
        render_header.state_hash_hi = state_hash_hi;
        render_header.camera_fov_y_rad = self.camera.fov_y_rad;
        render_header.camera_aspect = self.camera.aspect_ratio;
        render_header.camera_near = self.camera.near_plane;
        render_header.subpixel_culled_count =
            self.polish.as_ref().map_or(0, |p| p.subpixel_culled_count);
        render_header.cull_duration_us_q8 = cull_duration_us_q8;
        render_header.physics_awake_count = self.physics.awake_body_count();
        render_header._reserved = [0; 4];
    }
}
