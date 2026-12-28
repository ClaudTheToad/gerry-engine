//! Vertical Slice Player Capsule Controller (`run`, `dash` w/ i-frames, Rapier KCC slide & autostep, HP).

use crate::physics::{det_cos_sin, PhysicsBackend};
use gerry_abi::{
    InputFrameState, ACTION_ABILITY_2, ACTION_MOVE_BACKWARD, ACTION_MOVE_FORWARD, ACTION_MOVE_LEFT,
    ACTION_MOVE_RIGHT, ACTION_SECONDARY_FIRE, ACTION_SPRINT, GAMEPAD_AXIS_LEFT_X,
    GAMEPAD_AXIS_LEFT_Y, GAMEPAD_SNORM16_INV_SCALE,
};

pub const PLAYER_RADIUS_M: f32 = 0.42;
pub const PLAYER_HALF_HEIGHT_M: f32 = 0.58;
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
    pub vel_y: f32,
    pub grounded: bool,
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
            vel_y: 0.0,
            grounded: true,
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

    /// Steps player movement using `InputFrameState`, orientation, and Rapier capsule KCC
    /// (`radius = 0.42`, `half_h = 0.58`, `autostep(max_h = 0.80, min_w = 0.35)`).
    pub fn step<B: PhysicsBackend>(
        &mut self,
        dt: f32,
        input: &InputFrameState,
        pressed_edges: u64,
        yaw_rad: f32,
        pitch_rad: f32,
        physics: &mut B,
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

        const EYE_ABOVE_CENTER: f32 =
            PLAYER_EYE_HEIGHT_M - (PLAYER_HALF_HEIGHT_M + PLAYER_RADIUS_M);
        let capsule_center = [self.pos[0], self.pos[1] - EYE_ABOVE_CENTER, self.pos[2]];
        let sim_vy = if self.grounded {
            -0.5
        } else {
            (self.vel_y - 19.62 * dt).max(-20.0)
        };
        let desired = [vx * dt, sim_vy * dt, vz * dt];
        let (eff, grounded, _sliding) = physics.step_capsule_character(
            capsule_center,
            desired,
            PLAYER_RADIUS_M,
            PLAYER_HALF_HEIGHT_M,
            0.80,
            0.35,
            0.25,
            dt,
        );
        self.pos = [
            capsule_center[0] + eff[0],
            capsule_center[1] + eff[1] + EYE_ABOVE_CENTER,
            capsule_center[2] + eff[2],
        ];
        self.grounded = grounded;
        self.vel_y = if grounded {
            0.0
        } else if dt > 1.0e-6 {
            (eff[1] / dt).min(0.0)
        } else {
            sim_vy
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
