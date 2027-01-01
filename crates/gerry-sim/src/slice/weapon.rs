//! Vertical Slice Player Weapons: Hitscan Rifle + 6m Pulse Bullet-Cancel (`ACTION_ABILITY_1`).

use super::bullets::SliceBullets;
use super::enemies::{SliceEnemies, SLICE_FACTION_PLAYER, SLICE_PLAYER_ENTITY_ID};
use crate::ai::AiWorld;
use crate::aosoa::AoSoAWorld;
use crate::physics::det_cos_sin;
use crate::static_scene::StaticScene;
use gerry_abi::{GameEventBuffer, ACTION_ABILITY_1, ACTION_PRIMARY_FIRE, GCOL_SHAPE_FLAG_PHYS};

pub const RIFLE_FIRE_CD_TICKS: u32 = 6;
pub const RIFLE_DAMAGE: f32 = 16.0;
pub const RIFLE_RANGE_M: f32 = 65.0;

pub const PULSE_RADIUS_M: f32 = 6.0;
pub const PULSE_COOLDOWN_TICKS: u32 = 480; // 8.0s
pub const PULSE_DAMAGE: f32 = 24.0;
pub const RIFLE_NOISE_RADIUS_M: f32 = 45.0;
pub const PULSE_NOISE_RADIUS_M: f32 = 30.0;

#[derive(Copy, Clone, Debug)]
pub struct SliceWeapon {
    pub fire_cd_ticks: u32,
    pub pulse_cd_ticks: u32,
    pub rng_state: u32,
    pub shots_fired: u32,
    pub bullets_cancelled_total: u32,
}

impl SliceWeapon {
    pub fn new(seed: u32) -> Self {
        Self {
            fire_cd_ticks: 0,
            pulse_cd_ticks: 0,
            rng_state: seed.max(1) ^ 0x517C_C1B7,
            shots_fired: 0,
            bullets_cancelled_total: 0,
        }
    }

    #[inline]
    fn next_rand_sym(&mut self) -> f32 {
        self.rng_state ^= self.rng_state << 13;
        self.rng_state ^= self.rng_state >> 17;
        self.rng_state ^= self.rng_state << 5;
        (((self.rng_state & 0xFFFF) as f32) * (1.0 / 32767.5)) - 1.0
    }

    /// Computes forward unit direction vector matching `Quat::from_rotation_y(yaw) * Quat::from_rotation_x(pitch) * (-Z)`.
    #[inline]
    pub fn aim_direction(yaw_rad: f32, pitch_rad: f32) -> [f32; 3] {
        let (cy, sy) = det_cos_sin(yaw_rad);
        let (cp, sp) = det_cos_sin(pitch_rad);
        [-sy * cp, sp, -cy * cp]
    }

    /// Steps rifle hitscan & Pulse bullet-cancel cooldowns and actions.
    /// Returns `(cancelled_bullets, shot_fired, boss_damaged_dmg)`.
    #[allow(clippy::too_many_arguments)]
    pub fn step(
        &mut self,
        buttons_held: u64,
        pressed_edges: u64,
        player_pos: [f32; 3],
        yaw_rad: f32,
        pitch_rad: f32,
        scene: &StaticScene,
        aosoa: &mut AoSoAWorld,
        bullets: &mut SliceBullets,
        enemies: &mut SliceEnemies,
        mut ai: Option<&mut AiWorld>,
        mut events: Option<&mut GameEventBuffer>,
        door_vulnerable: bool,
        boss_vulnerable: bool,
        tick: u32,
    ) -> (u32, bool, u32) {
        if self.fire_cd_ticks > 0 {
            self.fire_cd_ticks -= 1;
        }
        if self.pulse_cd_ticks > 0 {
            self.pulse_cd_ticks -= 1;
        }

        let mut cancelled_bullets = 0u32;
        let mut shot_fired = false;
        let mut score_delta = 0u32;

        // Ability 1: 6m Pulse bullet cancel + close shockwave damage
        if (pressed_edges & (1u64 << ACTION_ABILITY_1)) != 0 && self.pulse_cd_ticks == 0 {
            self.pulse_cd_ticks = PULSE_COOLDOWN_TICKS;
            cancelled_bullets = bullets.cancel_in_radius(aosoa, player_pos, PULSE_RADIUS_M);
            self.bullets_cancelled_total += cancelled_bullets;
            score_delta += cancelled_bullets;
            enemies.apply_radial_damage(
                aosoa,
                player_pos,
                PULSE_RADIUS_M,
                PULSE_DAMAGE,
                ai.as_deref_mut(),
                events.as_deref_mut(),
                tick,
            );
            if let Some(ai_w) = ai.as_deref_mut() {
                ai_w.emit_noise(
                    SLICE_PLAYER_ENTITY_ID,
                    SLICE_FACTION_PLAYER,
                    player_pos,
                    PULSE_NOISE_RADIUS_M,
                    2,
                    tick,
                    None,
                    aosoa,
                );
            }
        }

        // Primary Fire: deterministic spread hitscan ray vs StaticScene (wall/door stop) & Enemies
        if (buttons_held & (1u64 << ACTION_PRIMARY_FIRE)) != 0 && self.fire_cd_ticks == 0 {
            self.fire_cd_ticks = RIFLE_FIRE_CD_TICKS;
            self.shots_fired += 1;
            shot_fired = true;

            let base_dir = Self::aim_direction(yaw_rad, pitch_rad);
            let sx = self.next_rand_sym() * 0.008;
            let sy = self.next_rand_sym() * 0.008;
            let mut dir = [base_dir[0] + sx, base_dir[1] + sy, base_dir[2] - sx * 0.25];
            let len_sq = dir[0] * dir[0] + dir[1] * dir[1] + dir[2] * dir[2];
            if len_sq > 1.0e-8 {
                let inv = 1.0 / len_sq.sqrt();
                dir = [dir[0] * inv, dir[1] * inv, dir[2] * inv];
            }

            let wall_hit =
                scene.raycast_closest(player_pos, dir, RIFLE_RANGE_M, GCOL_SHAPE_FLAG_PHYS, 0);
            let max_toi = wall_hit.map_or(RIFLE_RANGE_M, |(_, toi)| toi);

            if let Some(ai_w) = ai.as_deref_mut() {
                ai_w.emit_noise(
                    SLICE_PLAYER_ENTITY_ID,
                    SLICE_FACTION_PLAYER,
                    player_pos,
                    RIFLE_NOISE_RADIUS_M,
                    1,
                    tick,
                    None,
                    aosoa,
                );
            }

            let _ = door_vulnerable;
            let kill_score = enemies.apply_hitscan_ray(
                aosoa,
                player_pos,
                dir,
                max_toi,
                RIFLE_DAMAGE,
                boss_vulnerable,
                ai,
                events,
                tick,
            );
            score_delta += kill_score;
        }

        (cancelled_bullets, shot_fired, score_delta)
    }
}
