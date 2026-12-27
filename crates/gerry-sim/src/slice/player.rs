//! Vertical Slice Player Capsule Controller (`run`, `dash` w/ i-frames, swept AABB slide, HP).

use crate::physics::det_cos_sin;
use crate::static_scene::StaticScene;
use gerry_abi::{
    InputFrameState, ACTION_ABILITY_2, ACTION_MOVE_BACKWARD, ACTION_MOVE_FORWARD, ACTION_MOVE_LEFT,
    ACTION_MOVE_RIGHT, ACTION_SECONDARY_FIRE, ACTION_SPRINT, GAMEPAD_AXIS_LEFT_X,
    GAMEPAD_AXIS_LEFT_Y, GAMEPAD_SNORM16_INV_SCALE, GCOL_SHAPE_FLAG_PHYS,
};

pub const PLAYER_RADIUS_M: f32 = 0.42;
pub const PLAYER_EYE_HEIGHT_M: f32 = 1.6;
pub const PLAYER_RUN_SPEED: f32 = 7.5;
pub const PLAYER_SPRINT_SPEED: f32 = 9.5;
pub const PLAYER_DASH_SPEED: f32 = 16.0;
pub const PLAYER_DASH_DURATION_TICKS: u32 = 9; // 0.15 s
pub const PLAYER_DASH_COOLDOWN_TICKS: u32 = 72; // 1.2 s

#[derive(Copy, Clone, Debug)]
pub struct SlicePlayer {
    pub pos: [f32; 3],
    pub prev_pos: [f32; 3],
    pub yaw_rad: f32,
    pub pitch_rad: f32,
    pub hp: f32,
    pub hp_max: f32,
    pub invuln_ticks: u32,
    pub hit_iframe_ticks: u32,
    pub dash_ticks: u32,
    pub dash_cd_ticks: u32,
    pub dash_dir: [f32; 2],
}

impl SlicePlayer {
    pub fn new(difficulty: u32, spawn: [f32; 3]) -> Self {
        let (hp_max, hit_iframe_ticks) = match difficulty {
            0 => (150.0, 54), // Story: 0.9s i-frames
            2 => (80.0, 24),  // Stress: 0.4s i-frames
            3 => (150.0, 54), // Mobile: 0.9s i-frames
            _ => (100.0, 36), // Normal: 0.6s i-frames
        };
        Self {
            pos: spawn,
            prev_pos: spawn,
            yaw_rad: 0.0,
            pitch_rad: 0.0,
            hp: hp_max,
            hp_max,
            invuln_ticks: 0,
            hit_iframe_ticks,
            dash_ticks: 0,
            dash_cd_ticks: 0,
            dash_dir: [0.0, -1.0],
        }
    }

    #[inline(always)]
    pub fn is_invulnerable(&self) -> bool {
        self.invuln_ticks > 0 || self.dash_ticks > 0
    }

    /// Steps player movement using `InputFrameState`, orientation, and swept X/Z static AABB slide.
    pub fn step(
        &mut self,
        dt: f32,
        input: &InputFrameState,
        pressed_edges: u64,
        yaw_rad: f32,
        pitch_rad: f32,
        scene: &StaticScene,
    ) {
        self.prev_pos = self.pos;
        self.yaw_rad = yaw_rad;
        self.pitch_rad = pitch_rad;

        if self.invuln_ticks > 0 {
            self.invuln_ticks -= 1;
        }
        if self.dash_cd_ticks > 0 {
            self.dash_cd_ticks -= 1;
        }

        let held = input.buttons_held;
        let fwd_k = ((held >> ACTION_MOVE_FORWARD) & 1) as f32
            - ((held >> ACTION_MOVE_BACKWARD) & 1) as f32;
        let strafe_k =
            ((held >> ACTION_MOVE_RIGHT) & 1) as f32 - ((held >> ACTION_MOVE_LEFT) & 1) as f32;

        let lx =
            (input.gamepad_axes_snorm16[GAMEPAD_AXIS_LEFT_X] as f32) * GAMEPAD_SNORM16_INV_SCALE;
        let ly =
            (input.gamepad_axes_snorm16[GAMEPAD_AXIS_LEFT_Y] as f32) * GAMEPAD_SNORM16_INV_SCALE;

        let move_fwd = (fwd_k - if ly.abs() > 0.15 { ly } else { 0.0 }).clamp(-1.0, 1.0);
        let move_right = (strafe_k + if lx.abs() > 0.15 { lx } else { 0.0 }).clamp(-1.0, 1.0);

        // Camera frame XZ axes matching Glam `Quat::from_rotation_y(yaw) * (-Z, X)`
        let (cy, sy) = det_cos_sin(yaw_rad);
        let fwd_xz = [-sy, -cy];
        let right_xz = [cy, -sy];

        let mut wish_x = fwd_xz[0] * move_fwd + right_xz[0] * move_right;
        let mut wish_z = fwd_xz[1] * move_fwd + right_xz[1] * move_right;
        let wlen_sq = wish_x * wish_x + wish_z * wish_z;
        if wlen_sq > 1.0e-5 {
            let inv = 1.0 / wlen_sq.sqrt();
            wish_x *= inv;
            wish_z *= inv;
        } else {
            wish_x = 0.0;
            wish_z = 0.0;
        }

        let dash_pressed =
            (pressed_edges & ((1u64 << ACTION_ABILITY_2) | (1u64 << ACTION_SECONDARY_FIRE))) != 0;
        if dash_pressed && self.dash_cd_ticks == 0 && self.dash_ticks == 0 {
            self.dash_ticks = PLAYER_DASH_DURATION_TICKS;
            self.dash_cd_ticks = PLAYER_DASH_COOLDOWN_TICKS;
            self.dash_dir = if wlen_sq > 1.0e-5 {
                [wish_x, wish_z]
            } else {
                fwd_xz
            };
        }

        let (vx, vz) = if self.dash_ticks > 0 {
            self.dash_ticks -= 1;
            (
                self.dash_dir[0] * PLAYER_DASH_SPEED,
                self.dash_dir[1] * PLAYER_DASH_SPEED,
            )
        } else {
            let speed = if ((held >> ACTION_SPRINT) & 1) != 0 {
                PLAYER_SPRINT_SPEED
            } else {
                PLAYER_RUN_SPEED
            };
            (wish_x * speed, wish_z * speed)
        };

        let mut nx = self.pos[0] + vx * dt;
        let mut nz = self.pos[2] + vz * dt;
        let r = PLAYER_RADIUS_M;

        // Axis-separated Minkowski AABB push-out against enabled tall walls/pillars/closed Door D
        let shapes = scene.shapes();
        for (i, s) in shapes.iter().enumerate() {
            if !scene.is_shape_enabled(i) || (s.flags & GCOL_SHAPE_FLAG_PHYS) == 0 {
                continue;
            }
            // Ignore ground slab and low 0.7m Boss Dais (player walks onto dais cleanly).
            if s.aabb_max[1] <= 0.75 || s.aabb_min[1] >= 3.0 {
                continue;
            }
            let min_x = s.aabb_min[0] - r;
            let max_x = s.aabb_max[0] + r;
            let min_z = s.aabb_min[2] - r;
            let max_z = s.aabb_max[2] + r;

            if nx > min_x && nx < max_x && self.pos[2] > min_z && self.pos[2] < max_z {
                let dl = (nx - min_x).abs();
                let dr = (max_x - nx).abs();
                nx = if dl < dr {
                    min_x - 1.0e-3
                } else {
                    max_x + 1.0e-3
                };
            }
        }
        for (i, s) in shapes.iter().enumerate() {
            if !scene.is_shape_enabled(i) || (s.flags & GCOL_SHAPE_FLAG_PHYS) == 0 {
                continue;
            }
            if s.aabb_max[1] <= 0.75 || s.aabb_min[1] >= 3.0 {
                continue;
            }
            let min_x = s.aabb_min[0] - r;
            let max_x = s.aabb_max[0] + r;
            let min_z = s.aabb_min[2] - r;
            let max_z = s.aabb_max[2] + r;

            if nx > min_x && nx < max_x && nz > min_z && nz < max_z {
                let db = (nz - min_z).abs();
                let dt_z = (max_z - nz).abs();
                nz = if db < dt_z {
                    min_z - 1.0e-3
                } else {
                    max_z + 1.0e-3
                };
            }
        }

        self.pos[0] = nx.clamp(-15.5, 30.8);
        self.pos[2] = nz.clamp(-21.5, 39.5);
        // Step smoothly onto Boss Dais if inside `[16.5..23.5, -6.5..0.5]`
        let on_dais = (16.5..=23.5).contains(&self.pos[0]) && (-6.5..=0.5).contains(&self.pos[2]);
        self.pos[1] = if on_dais {
            0.7 + PLAYER_EYE_HEIGHT_M
        } else {
            PLAYER_EYE_HEIGHT_M
        };
    }

    pub fn try_take_damage(&mut self, dmg: f32) -> bool {
        if self.is_invulnerable() || self.hp <= 0.0 || dmg <= 0.0 {
            return false;
        }
        self.hp = (self.hp - dmg).max(0.0);
        self.invuln_ticks = self.hit_iframe_ticks;
        true
    }
}
