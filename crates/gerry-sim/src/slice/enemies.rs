//! Vertical Slice Enemies: Tutorial Dummies, Flow-Guided Husks (`<= 64`),
//! Spiral Turrets (`6..=8`), 3-Phase Warden Boss, and HP Pickups.

use super::bullets::SliceBullets;
use super::level::SLICE_BOSS_DAIS_POS;
use crate::aosoa::AoSoAWorld;
use crate::nav::FlowQuery;
use crate::physics::det_cos_sin;
use gerry_abi::NAV_AT_GOAL;

pub const DUMMY_ENTITY_BASE: u32 = 0;
pub const MAX_DUMMIES: usize = 3;

pub const HUSK_ENTITY_BASE: u32 = 4;
pub const MAX_HUSKS: usize = 64;

pub const TURRET_ENTITY_BASE: u32 = 68;
pub const MAX_TURRETS: usize = 8;

pub const BOSS_ENTITY_ID: u32 = 76;
pub const PICKUP_ENTITY_BASE: u32 = 80;
pub const MAX_PICKUPS: usize = 16;

pub const SLICE_BUCKET_ENEMY: u8 = 26;
pub const SLICE_BUCKET_TURRET: u8 = 27;
pub const SLICE_BUCKET_BOSS: u8 = 28;
pub const SLICE_BUCKET_PICKUP: u8 = 29;

#[derive(Copy, Clone, Debug)]
pub struct DummyState {
    pub alive: bool,
    pub pos: [f32; 3],
    pub hp: f32,
}

#[derive(Copy, Clone, Debug)]
pub struct HuskState {
    pub alive: bool,
    pub pos: [f32; 3],
    pub vel: [f32; 2],
    pub hp: f32,
    pub attack_cd: u32,
}

#[derive(Copy, Clone, Debug)]
pub struct TurretState {
    pub alive: bool,
    pub active: bool,
    pub pos: [f32; 3],
    pub hp: f32,
    pub angle_rad: f32,
    pub fire_cd: u32,
}

#[derive(Copy, Clone, Debug)]
pub struct BossState {
    pub active: bool,
    pub alive: bool,
    pub pos: [f32; 3],
    pub hp: f32,
    pub hp_max: f32,
    pub angle_rad: f32,
    pub stage: u8,
    pub vent_timer: u32,
    pub vulnerable: bool,
    pub enraged: bool,
}

#[derive(Copy, Clone, Debug)]
pub struct PickupState {
    pub active: bool,
    pub pos: [f32; 3],
}

pub struct EnemyStepSummary {
    pub kills_delta: u32,
    pub score_delta: u32,
    pub melee_damage: f32,
    pub pickup_healed: f32,
    pub boss_killed: bool,
}

pub struct SliceEnemies {
    pub dummies: [DummyState; MAX_DUMMIES],
    pub husks: [HuskState; MAX_HUSKS],
    pub turrets: [TurretState; MAX_TURRETS],
    pub boss: BossState,
    pub pickups: [PickupState; MAX_PICKUPS],
    pickup_rover: usize,
    pub difficulty: u32,
}

impl SliceEnemies {
    pub fn new(difficulty: u32, aosoa: &mut AoSoAWorld) -> Self {
        let dummy_coords = [[-11.0, 1.2, 29.0], [-8.0, 1.2, 27.5], [-5.0, 1.2, 29.0]];
        let mut dummies = [DummyState {
            alive: false,
            pos: [0.0; 3],
            hp: 0.0,
        }; MAX_DUMMIES];
        for i in 0..MAX_DUMMIES {
            dummies[i] = DummyState {
                alive: true,
                pos: dummy_coords[i],
                hp: 40.0,
            };
            aosoa.spawn_entity_at(
                DUMMY_ENTITY_BASE + i as u32,
                dummy_coords[i],
                [0.0, 0.0, 0.0, 1.0],
                0.7,
                0.7,
                [0.0; 3],
                0.0,
                SLICE_BUCKET_ENEMY,
                true,
            );
        }

        let turret_coords = [
            [11.0, 1.5, 8.0],
            [11.0, 1.5, -14.0],
            [18.0, 1.5, 9.5],
            [18.0, 1.5, -15.5],
            [25.5, 1.5, 6.5],
            [25.5, 1.5, -12.5],
            [28.5, 1.5, -0.5],
            [28.5, 1.5, -5.5],
        ];
        let turret_hp = match difficulty {
            0 => 90.0,
            2 => 160.0,
            3 => 100.0,
            _ => 120.0,
        };
        let mut turrets = [TurretState {
            alive: false,
            active: false,
            pos: [0.0; 3],
            hp: 0.0,
            angle_rad: 0.0,
            fire_cd: 0,
        }; MAX_TURRETS];
        for i in 0..MAX_TURRETS {
            turrets[i] = TurretState {
                alive: true,
                active: false,
                pos: turret_coords[i],
                hp: turret_hp,
                angle_rad: (i as f32) * core::f32::consts::FRAC_PI_4,
                fire_cd: (i as u32) * 2,
            };
        }

        let boss_hp = match difficulty {
            0 => 900.0,
            2 => 2100.0,
            3 => 1100.0,
            _ => 1500.0,
        };

        Self {
            dummies,
            husks: [HuskState {
                alive: false,
                pos: [0.0; 3],
                vel: [0.0; 2],
                hp: 0.0,
                attack_cd: 0,
            }; MAX_HUSKS],
            turrets,
            boss: BossState {
                active: false,
                alive: true,
                pos: [SLICE_BOSS_DAIS_POS[0], 2.0, SLICE_BOSS_DAIS_POS[2]],
                hp: boss_hp,
                hp_max: boss_hp,
                angle_rad: 0.0,
                stage: 0,
                vent_timer: 0,
                vulnerable: true,
                enraged: false,
            },
            pickups: [PickupState {
                active: false,
                pos: [0.0; 3],
            }; MAX_PICKUPS],
            pickup_rover: 0,
            difficulty,
        }
    }

    /// Returns `[x, y, z]` of a priority alive target for scripted test bots / HUD indicators.
    pub fn nearest_target_pos(&self, from: [f32; 3]) -> Option<[f32; 3]> {
        let mut best_d2 = f32::INFINITY;
        let mut best: Option<[f32; 3]> = None;
        let mut check = |p: [f32; 3]| {
            let dx = p[0] - from[0];
            let dy = p[1] - from[1];
            let dz = p[2] - from[2];
            let d2 = dx * dx + dy * dy + dz * dz;
            if d2 < best_d2 {
                best_d2 = d2;
                best = Some(p);
            }
        };
        if self.boss.active && self.boss.alive {
            return Some(self.boss.pos);
        }
        for h in &self.husks {
            if h.alive {
                check(h.pos);
            }
        }
        for t in &self.turrets {
            if t.alive && t.active {
                check(t.pos);
            }
        }
        if let Some(hit) = best {
            return Some(hit);
        }
        let mut d_best_d2 = f32::INFINITY;
        let mut d_best = None;
        for d in &self.dummies {
            if d.alive {
                let dx = d.pos[0] - from[0];
                let dy = d.pos[1] - from[1];
                let dz = d.pos[2] - from[2];
                let d2 = dx * dx + dy * dy + dz * dz;
                if d2 < d_best_d2 {
                    d_best_d2 = d2;
                    d_best = Some(d.pos);
                }
            }
        }
        d_best
    }

    pub fn dummies_alive(&self) -> u32 {
        self.dummies.iter().filter(|d| d.alive).count() as u32
    }

    pub fn wave1_alive(&self) -> u32 {
        let h = self.husks.iter().filter(|h| h.alive).count() as u32;
        let t = self.turrets[..6]
            .iter()
            .filter(|t| t.alive && t.active)
            .count() as u32;
        h + t
    }

    pub fn total_combat_enemies_alive(&self) -> u32 {
        let d = self.dummies_alive();
        let h = self.husks.iter().filter(|h| h.alive).count() as u32;
        let t = self.turrets.iter().filter(|t| t.alive && t.active).count() as u32;
        let b = if self.boss.active && self.boss.alive {
            1
        } else {
            0
        };
        d + h + t + b
    }

    /// Spawns Wave 1 Curtain (`6` spiral Turrets + initial Husk squad) inside Arena C.
    pub fn spawn_wave1(&mut self, aosoa: &mut AoSoAWorld) {
        for (i, t) in self.turrets[..6].iter_mut().enumerate() {
            if t.alive && !t.active {
                t.active = true;
                aosoa.spawn_entity_at(
                    TURRET_ENTITY_BASE + i as u32,
                    t.pos,
                    [0.0, 0.0, 0.0, 1.0],
                    0.9,
                    0.9,
                    [0.0; 3],
                    0.0,
                    SLICE_BUCKET_TURRET,
                    true,
                );
            }
        }
        self.spawn_husk_pack(0, 16, aosoa);
    }

    /// Spawns Wave 2 Rush (remaining Turrets + Husk rush up to 64 total).
    pub fn spawn_wave2(&mut self, aosoa: &mut AoSoAWorld) {
        for (i, t) in self.turrets[6..].iter_mut().enumerate() {
            if t.alive && !t.active {
                t.active = true;
                aosoa.spawn_entity_at(
                    TURRET_ENTITY_BASE + 6 + i as u32,
                    t.pos,
                    [0.0, 0.0, 0.0, 1.0],
                    0.9,
                    0.9,
                    [0.0; 3],
                    0.0,
                    SLICE_BUCKET_TURRET,
                    true,
                );
            }
        }
        self.spawn_husk_pack(16, MAX_HUSKS - 16, aosoa);
    }

    pub fn activate_boss(&mut self, aosoa: &mut AoSoAWorld) {
        if !self.boss.active && self.boss.alive {
            self.boss.active = true;
            self.boss.vulnerable = true;
            aosoa.spawn_entity_at(
                BOSS_ENTITY_ID,
                self.boss.pos,
                [0.0, 0.0, 0.0, 1.0],
                1.6,
                1.6,
                [0.0; 3],
                0.0,
                SLICE_BUCKET_BOSS,
                true,
            );
        }
    }

    fn spawn_husk_pack(&mut self, start_idx: usize, count: usize, aosoa: &mut AoSoAWorld) {
        let hp = match self.difficulty {
            0 => 40.0,
            2 => 65.0,
            _ => 50.0,
        };
        let end = (start_idx + count).min(MAX_HUSKS);
        for (i, husk) in self.husks.iter_mut().enumerate().take(end).skip(start_idx) {
            if husk.alive {
                continue;
            }
            let row = (i - start_idx) / 8;
            let col = (i - start_idx) % 8;
            let x = 16.5 + (row as f32) * 1.9;
            let z = -12.0 + (col as f32) * 2.8;
            *husk = HuskState {
                alive: true,
                pos: [x, 1.0, z],
                vel: [0.0; 2],
                hp,
                attack_cd: 30 + ((i as u32) & 15) * 4,
            };
            aosoa.spawn_entity_at(
                HUSK_ENTITY_BASE + i as u32,
                [x, 1.0, z],
                [0.0, 0.0, 0.0, 1.0],
                0.65,
                0.65,
                [0.0; 3],
                0.0,
                SLICE_BUCKET_ENEMY,
                true,
            );
        }
    }

    fn spawn_pickup(&mut self, aosoa: &mut AoSoAWorld, pos: [f32; 3]) {
        let idx = self.pickup_rover % MAX_PICKUPS;
        self.pickup_rover = self.pickup_rover.wrapping_add(1);
        self.pickups[idx] = PickupState {
            active: true,
            pos: [pos[0], 0.7, pos[2]],
        };
        aosoa.spawn_entity_at(
            PICKUP_ENTITY_BASE + idx as u32,
            [pos[0], 0.7, pos[2]],
            [0.0, 0.0, 0.0, 1.0],
            0.4,
            0.4,
            [0.0; 3],
            2.5,
            SLICE_BUCKET_PICKUP,
            true,
        );
    }

    #[inline]
    fn ray_sphere_toi(orig: [f32; 3], dir: [f32; 3], center: [f32; 3], radius: f32) -> Option<f32> {
        let oc = [
            orig[0] - center[0],
            orig[1] - center[1],
            orig[2] - center[2],
        ];
        let b = oc[0] * dir[0] + oc[1] * dir[1] + oc[2] * dir[2];
        let c = oc[0] * oc[0] + oc[1] * oc[1] + oc[2] * oc[2] - radius * radius;
        let disc = b * b - c;
        if disc < 0.0 {
            return None;
        }
        let sq = disc.sqrt();
        let t0 = -b - sq;
        if t0 >= 0.0 {
            return Some(t0);
        }
        let t1 = -b + sq;
        if t1 >= 0.0 {
            Some(t1)
        } else {
            None
        }
    }

    /// Applies hitscan rifle damage to the nearest enemy along `(orig, dir)` within `max_toi`.
    /// Returns score gained on kill.
    #[allow(clippy::too_many_arguments)]
    pub fn apply_hitscan_ray(
        &mut self,
        aosoa: &mut AoSoAWorld,
        orig: [f32; 3],
        dir: [f32; 3],
        max_toi: f32,
        dmg: f32,
        boss_vulnerable: bool,
        _tick: u32,
    ) -> u32 {
        #[derive(Copy, Clone)]
        enum Target {
            None,
            Dummy(usize),
            Husk(usize),
            Turret(usize),
            Boss,
        }

        let mut best_t = max_toi;
        let mut best = Target::None;

        for (i, d) in self.dummies.iter().enumerate() {
            if d.alive {
                if let Some(t) = Self::ray_sphere_toi(orig, dir, d.pos, 0.85) {
                    if t < best_t {
                        best_t = t;
                        best = Target::Dummy(i);
                    }
                }
            }
        }
        for (i, h) in self.husks.iter().enumerate() {
            if h.alive {
                if let Some(t) = Self::ray_sphere_toi(orig, dir, h.pos, 0.80) {
                    if t < best_t {
                        best_t = t;
                        best = Target::Husk(i);
                    }
                }
            }
        }
        for (i, tr) in self.turrets.iter().enumerate() {
            if tr.alive && tr.active {
                if let Some(t) = Self::ray_sphere_toi(orig, dir, tr.pos, 0.95) {
                    if t < best_t {
                        best_t = t;
                        best = Target::Turret(i);
                    }
                }
            }
        }
        if self.boss.active && self.boss.alive {
            if let Some(t) = Self::ray_sphere_toi(orig, dir, self.boss.pos, 1.55) {
                if t < best_t {
                    best = Target::Boss;
                }
            }
        }

        match best {
            Target::None => 0,
            Target::Dummy(i) => {
                self.dummies[i].hp -= dmg;
                if self.dummies[i].hp <= 0.0 {
                    self.dummies[i].alive = false;
                    aosoa.despawn_entity(DUMMY_ENTITY_BASE + i as u32);
                    50
                } else {
                    0
                }
            }
            Target::Husk(i) => {
                self.husks[i].hp -= dmg;
                if self.husks[i].hp <= 0.0 {
                    self.husks[i].alive = false;
                    let p = self.husks[i].pos;
                    aosoa.despawn_entity(HUSK_ENTITY_BASE + i as u32);
                    if (i & 1) == 0 {
                        self.spawn_pickup(aosoa, p);
                    }
                    100
                } else {
                    0
                }
            }
            Target::Turret(i) => {
                self.turrets[i].hp -= dmg;
                if self.turrets[i].hp <= 0.0 {
                    self.turrets[i].alive = false;
                    let p = self.turrets[i].pos;
                    aosoa.despawn_entity(TURRET_ENTITY_BASE + i as u32);
                    self.spawn_pickup(aosoa, p);
                    250
                } else {
                    0
                }
            }
            Target::Boss => {
                let eff_dmg = if boss_vulnerable {
                    dmg * 1.8
                } else {
                    dmg * 0.55
                };
                self.boss.hp = (self.boss.hp - eff_dmg).max(0.0);
                if self.boss.hp <= 0.0 {
                    self.boss.alive = false;
                    aosoa.despawn_entity(BOSS_ENTITY_ID);
                    2000
                } else {
                    0
                }
            }
        }
    }

    pub fn apply_radial_damage(
        &mut self,
        aosoa: &mut AoSoAWorld,
        center: [f32; 3],
        radius: f32,
        dmg: f32,
    ) {
        let r2 = radius * radius;
        for (i, h) in self.husks.iter_mut().enumerate() {
            if !h.alive {
                continue;
            }
            let dx = h.pos[0] - center[0];
            let dz = h.pos[2] - center[2];
            let d2 = dx * dx + dz * dz;
            if d2 <= r2 {
                h.hp -= dmg;
                if h.hp <= 0.0 {
                    h.alive = false;
                    aosoa.despawn_entity(HUSK_ENTITY_BASE + i as u32);
                } else if d2 > 1.0e-4 {
                    let inv = 1.0 / d2.sqrt();
                    h.pos[0] = (h.pos[0] + dx * inv * 1.5).clamp(3.8, 30.2);
                    h.pos[2] = (h.pos[2] + dz * inv * 1.5).clamp(-21.0, 13.0);
                }
            }
        }
    }

    /// Advances Husks (using `NavWorld` `FlowQuery` + pairwise separation), Turret spirals,
    /// Warden Boss 3-phase pattern + enrage (`2:45`), and HP pickups.
    #[allow(clippy::too_many_arguments)]
    pub fn step<F: FlowQuery>(
        &mut self,
        dt: f32,
        tick: u32,
        player_pos: [f32; 3],
        door_open: bool,
        nav: Option<&F>,
        aosoa: &mut AoSoAWorld,
        bullets: &mut SliceBullets,
    ) -> EnemyStepSummary {
        let mut summary = EnemyStepSummary {
            kills_delta: 0,
            score_delta: 0,
            melee_damage: 0.0,
            pickup_healed: 0.0,
            boss_killed: !self.boss.alive,
        };

        // 1. Husks: FlowQuery pursuit + pairwise local separation
        let husk_positions: [[f32; 3]; MAX_HUSKS] = core::array::from_fn(|i| self.husks[i].pos);
        let husk_alive: [bool; MAX_HUSKS] = core::array::from_fn(|i| self.husks[i].alive);

        for (i, h) in self.husks.iter_mut().enumerate() {
            if !h.alive {
                continue;
            }
            let (mut gx, mut gz) = (player_pos[0] - h.pos[0], player_pos[2] - h.pos[2]);
            if let Some(flow) = nav {
                if flow.slot_is_ready(0) {
                    let (code, dir) = flow.sample_flow(0, h.pos[0], h.pos[2]);
                    if code < 8 || code == NAV_AT_GOAL {
                        gx = dir[0];
                        gz = dir[1];
                    }
                }
            }
            let g_len_sq = gx * gx + gz * gz;
            if g_len_sq > 1.0e-4 {
                let inv = 1.0 / g_len_sq.sqrt();
                gx *= inv;
                gz *= inv;
            }

            // Local separation across sibling Husks
            let mut sx = 0.0f32;
            let mut sz = 0.0f32;
            for j in 0..MAX_HUSKS {
                if i == j || !husk_alive[j] {
                    continue;
                }
                let rx = h.pos[0] - husk_positions[j][0];
                let rz = h.pos[2] - husk_positions[j][2];
                let d2 = rx * rx + rz * rz;
                if d2 > 1.0e-5 && d2 < 2.25 {
                    let inv = (1.5 - d2.sqrt()) / d2.sqrt();
                    sx += rx * inv;
                    sz += rz * inv;
                }
            }

            let speed = if door_open { 3.2 } else { 1.0 };
            h.vel[0] = (gx * speed + sx * 2.5).clamp(-5.0, 5.0);
            h.vel[1] = (gz * speed + sz * 2.5).clamp(-5.0, 5.0);
            let min_x = if door_open { -3.2 } else { 3.8 };
            h.pos[0] = (h.pos[0] + h.vel[0] * dt).clamp(min_x, 30.2);
            h.pos[2] = (h.pos[2] + h.vel[1] * dt).clamp(-21.0, 13.0);

            aosoa.snapshot_curr_to_prev_single(HUSK_ENTITY_BASE + i as u32);
            aosoa.write_awake_pose(
                HUSK_ENTITY_BASE + i as u32,
                h.pos,
                [0.0, 0.0, 0.0, 1.0],
                0.1,
            );

            let dx = player_pos[0] - h.pos[0];
            let dz = player_pos[2] - h.pos[2];
            if dx * dx + dz * dz < 1.15 * 1.15 && h.attack_cd == 0 {
                h.attack_cd = 45;
                summary.melee_damage += 12.0;
            }
            if h.attack_cd > 0 {
                h.attack_cd -= 1;
            }
        }

        // 2. Turrets: Spiral emitters (Stress difficulty drives up to 10,000 live projectiles!)
        let (fire_period, arms, bullet_speed, ttl) = match self.difficulty {
            0 => (10u32, 4usize, 7.5f32, 160u16),
            2 => (1u32, 16usize, 4.2f32, 220u16),
            3 => (8u32, 4usize, 7.0f32, 150u16),
            _ => (6u32, 6usize, 7.2f32, 180u16),
        };
        for t in &mut self.turrets {
            if !t.alive || !t.active {
                continue;
            }
            t.angle_rad += if self.difficulty == 2 { 0.095 } else { 0.055 };
            if t.fire_cd > 0 {
                t.fire_cd -= 1;
                continue;
            }
            t.fire_cd = fire_period.saturating_sub(1);
            let step_a = core::f32::consts::TAU / (arms as f32);
            for k in 0..arms {
                let ang = t.angle_rad + (k as f32) * step_a;
                let (c, s) = det_cos_sin(ang);
                if !bullets.spawn(
                    aosoa,
                    [t.pos[0] + c * 0.8, 1.5, t.pos[2] + s * 0.8],
                    [c * bullet_speed, 0.0, s * bullet_speed],
                    ttl,
                ) {
                    break;
                }
            }
        }

        // 3. Boss Warden: 3-phase venting cycle + 2:45 (tick 9,900) enrage
        if self.boss.active && self.boss.alive {
            let hp_frac = self.boss.hp / self.boss.hp_max.max(1.0);
            self.boss.stage = if hp_frac > 0.66 {
                0
            } else if hp_frac > 0.33 {
                1
            } else {
                2
            };
            if tick >= 9_900 || self.boss.stage == 2 {
                self.boss.enraged = true;
            }
            self.boss.vent_timer = (self.boss.vent_timer + 1) % 300;
            self.boss.vulnerable = self.boss.vent_timer < 180;
            let spin_speed = if self.boss.enraged { 0.11 } else { 0.07 };
            self.boss.angle_rad += spin_speed;

            let boss_period = if self.difficulty == 2 {
                1
            } else if self.boss.enraged {
                3
            } else {
                5
            };
            if tick.is_multiple_of(boss_period) {
                let b_arms = if self.difficulty == 2 {
                    20
                } else {
                    8 + (self.boss.stage as usize) * 4
                };
                let b_spd = if self.difficulty == 2 {
                    4.5
                } else if self.boss.enraged {
                    9.0
                } else {
                    7.0
                };
                let step_a = core::f32::consts::TAU / (b_arms as f32);
                for k in 0..b_arms {
                    let ang = self.boss.angle_rad + (k as f32) * step_a;
                    let (c, s) = det_cos_sin(ang);
                    if !bullets.spawn(
                        aosoa,
                        [self.boss.pos[0] + c * 1.4, 1.6, self.boss.pos[2] + s * 1.4],
                        [c * b_spd, 0.0, s * b_spd],
                        200,
                    ) {
                        break;
                    }
                }
            }
        }

        // 4. Pickups (+20 HP within 1.8m)
        for (i, p) in self.pickups.iter_mut().enumerate() {
            if !p.active {
                continue;
            }
            let dx = player_pos[0] - p.pos[0];
            let dz = player_pos[2] - p.pos[2];
            if dx * dx + dz * dz <= 1.8 * 1.8 {
                p.active = false;
                aosoa.despawn_entity(PICKUP_ENTITY_BASE + i as u32);
                summary.pickup_healed += 20.0;
            }
        }

        summary
    }
}
