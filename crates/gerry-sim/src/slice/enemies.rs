//! Vertical Slice Enemies: Tutorial Dummies, Flow-Guided Husks (`<= 64`),
//! Spiral Turrets (`6..=8`), 3-Phase Warden Boss, and HP Pickups.

use super::bullets::SliceBullets;
use super::level::SLICE_BOSS_DAIS_POS;
use crate::ai::archetype::{
    AgentDef, ARCHETYPE_FLAG_ALERT_ON_HIT, ARCHETYPE_FLAG_PERIPHERAL_SENSE,
};
use crate::ai::blackboard::{AI_STATE_ATTACK, AI_STATE_IDLE};
use crate::ai::AiWorld;
use crate::aosoa::AoSoAWorld;
use crate::nav::{FlowQuery, NavWorld};
use crate::physics::det_cos_sin;
use crate::static_scene::StaticScene;
use gerry_abi::{
    GameEventBuffer, AI_AGENT_FLAG_ALERTS_SQUAD, AI_AGENT_FLAG_NAV,
    AI_AGENT_FLAG_USES_ATTACK_TOKENS, AI_BRAIN_BEHAVIOR_TREE, AI_BRAIN_FSM, AI_LOD_AUTO,
    AI_LOD_FULL, AI_RELATION_HOSTILE, NAV_AT_GOAL, NAV_UNREACHED, NAV_WALL,
};

pub const SLICE_PLAYER_ENTITY_ID: u32 = 97;
pub const SLICE_FACTION_PLAYER: u8 = 0;
pub const SLICE_FACTION_ENEMY: u8 = 1;
pub const SLICE_ARCH_HUSK: u8 = 0;
pub const SLICE_ARCH_TURRET: u8 = 1;
pub const SLICE_ARCH_BOSS: u8 = 2;
pub const BOSS_ENRAGE_ACTIVE_TICKS: u32 = 1_800;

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

#[repr(u8)]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
pub enum BossFsmState {
    Dormant = 0,
    SpiralBarrage = 1,
    AimedSalvo = 2,
    Venting = 3,
    Enraged = 4,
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
    pub fsm_state: u8,
    pub active_ticks: u32,
    pub state_ticks: u32,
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
                fsm_state: BossFsmState::Dormant as u8,
                active_ticks: 0,
                state_ticks: 0,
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

    /// Configures Slice faction hostility, player targetability, and Husk/Turret/Boss archetypes in `AiWorld`.
    pub fn configure_ai(&self, ai: &mut AiWorld) {
        ai.factions.set_relation(
            SLICE_FACTION_ENEMY,
            SLICE_FACTION_PLAYER,
            AI_RELATION_HOSTILE,
            true,
        );
        ai.factions
            .mark_targetable(SLICE_PLAYER_ENTITY_ID, SLICE_FACTION_PLAYER, true, 1.0);

        let husk_hp = match self.difficulty {
            0 => 40.0,
            2 => 65.0,
            _ => 50.0,
        };
        let turret_hp = match self.difficulty {
            0 => 90.0,
            2 => 160.0,
            3 => 100.0,
            _ => 120.0,
        };

        ai.archetypes.set_def(
            SLICE_ARCH_HUSK,
            AgentDef {
                brain_kind: AI_BRAIN_FSM,
                move_speed: 3.2,
                sight_range: 42.0,
                sight_fov_cos: -1.0,
                hearing_range: 40.0,
                peripheral_radius: 4.5,
                attack_range: 1.35,
                preferred_range: 1.0,
                max_hp: husk_hp,
                attack_damage: 12.0,
                separation_radius: 1.15,
                strafe_weight: 0.15,
                attack_cooldown_ticks: 45,
                forget_ttl_ticks: 600,
                flags: ARCHETYPE_FLAG_PERIPHERAL_SENSE | ARCHETYPE_FLAG_ALERT_ON_HIT,
                ..AgentDef::default_melee()
            },
        );
        ai.archetypes.set_def(
            SLICE_ARCH_TURRET,
            AgentDef {
                brain_kind: AI_BRAIN_FSM,
                move_speed: 0.0,
                sight_range: 45.0,
                sight_fov_cos: -1.0,
                hearing_range: 24.0,
                attack_range: 42.0,
                preferred_range: 20.0,
                max_hp: turret_hp,
                separation_radius: 1.0,
                strafe_weight: 0.0,
                ..AgentDef::ranged_skirmisher()
            },
        );
        ai.archetypes.set_def(
            SLICE_ARCH_BOSS,
            AgentDef {
                brain_kind: AI_BRAIN_BEHAVIOR_TREE,
                move_speed: 0.0,
                sight_range: 48.0,
                sight_fov_cos: -1.0,
                hearing_range: 40.0,
                attack_range: 45.0,
                preferred_range: 18.0,
                max_hp: self.boss.hp_max,
                separation_radius: 1.6,
                strafe_weight: 0.0,
                ..AgentDef::tactical_leader()
            },
        );
    }

    /// Spawns Wave 1 Curtain (`6` spiral Turrets + initial Husk squad) inside Arena C.
    pub fn spawn_wave1(
        &mut self,
        aosoa: &mut AoSoAWorld,
        mut ai: Option<&mut AiWorld>,
        nav: Option<&mut NavWorld>,
    ) {
        let _ = nav;
        for (i, t) in self.turrets[..6].iter_mut().enumerate() {
            if t.alive && !t.active {
                t.active = true;
                let eid = TURRET_ENTITY_BASE + i as u32;
                aosoa.spawn_entity_at(
                    eid,
                    t.pos,
                    [0.0, 0.0, 0.0, 1.0],
                    0.9,
                    0.9,
                    [0.0; 3],
                    0.0,
                    SLICE_BUCKET_TURRET,
                    true,
                );
                if let Some(ai_w) = ai.as_deref_mut() {
                    ai_w.set_agent(
                        eid,
                        SLICE_ARCH_TURRET,
                        Some(AI_BRAIN_FSM),
                        SLICE_FACTION_ENEMY,
                        AI_LOD_AUTO,
                        0,
                        t.pos,
                        0.0,
                    );
                    ai_w.hot.hp[eid as usize] = t.hp;
                }
            }
        }
        self.spawn_husk_pack(0, 16, aosoa, ai);
    }

    /// Spawns Wave 2 Rush (remaining Turrets + Husk rush up to 64 total).
    pub fn spawn_wave2(
        &mut self,
        aosoa: &mut AoSoAWorld,
        mut ai: Option<&mut AiWorld>,
        nav: Option<&mut NavWorld>,
    ) {
        let _ = nav;
        for (i, t) in self.turrets[6..].iter_mut().enumerate() {
            if t.alive && !t.active {
                t.active = true;
                let eid = TURRET_ENTITY_BASE + 6 + i as u32;
                aosoa.spawn_entity_at(
                    eid,
                    t.pos,
                    [0.0, 0.0, 0.0, 1.0],
                    0.9,
                    0.9,
                    [0.0; 3],
                    0.0,
                    SLICE_BUCKET_TURRET,
                    true,
                );
                if let Some(ai_w) = ai.as_deref_mut() {
                    ai_w.set_agent(
                        eid,
                        SLICE_ARCH_TURRET,
                        Some(AI_BRAIN_FSM),
                        SLICE_FACTION_ENEMY,
                        AI_LOD_AUTO,
                        0,
                        t.pos,
                        0.0,
                    );
                    ai_w.hot.hp[eid as usize] = t.hp;
                }
            }
        }
        self.spawn_husk_pack(16, MAX_HUSKS - 16, aosoa, ai);
    }

    pub fn activate_boss(&mut self, aosoa: &mut AoSoAWorld, ai: Option<&mut AiWorld>) {
        if !self.boss.active && self.boss.alive {
            self.boss.active = true;
            self.boss.vulnerable = true;
            self.boss.fsm_state = BossFsmState::Venting as u8;
            self.boss.active_ticks = 0;
            self.boss.state_ticks = 0;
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
            if let Some(ai_w) = ai {
                ai_w.set_agent(
                    BOSS_ENTITY_ID,
                    SLICE_ARCH_BOSS,
                    Some(AI_BRAIN_BEHAVIOR_TREE),
                    SLICE_FACTION_ENEMY,
                    AI_LOD_FULL as u16,
                    AI_AGENT_FLAG_ALERTS_SQUAD,
                    self.boss.pos,
                    0.0,
                );
                ai_w.hot.hp[BOSS_ENTITY_ID as usize] = self.boss.hp;
            }
        }
    }

    fn spawn_husk_pack(
        &mut self,
        start_idx: usize,
        count: usize,
        aosoa: &mut AoSoAWorld,
        mut ai: Option<&mut AiWorld>,
    ) {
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
            let eid = HUSK_ENTITY_BASE + i as u32;
            aosoa.spawn_entity_at(
                eid,
                [x, 1.0, z],
                [0.0, 0.0, 0.0, 1.0],
                0.65,
                0.65,
                [0.0; 3],
                0.0,
                SLICE_BUCKET_ENEMY,
                true,
            );
            if let Some(ai_w) = ai.as_deref_mut() {
                ai_w.set_agent(
                    eid,
                    SLICE_ARCH_HUSK,
                    Some(AI_BRAIN_FSM),
                    SLICE_FACTION_ENEMY,
                    AI_LOD_AUTO,
                    AI_AGENT_FLAG_NAV
                        | AI_AGENT_FLAG_USES_ATTACK_TOKENS
                        | AI_AGENT_FLAG_ALERTS_SQUAD,
                    [x, 1.0, z],
                    0.0,
                );
                ai_w.hot.hp[eid as usize] = hp;
            }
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
        mut ai: Option<&mut AiWorld>,
        mut events: Option<&mut GameEventBuffer>,
        tick: u32,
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
                let eid = HUSK_ENTITY_BASE + i as u32;
                self.husks[i].hp -= dmg;
                if let Some(ai_w) = ai.as_deref_mut() {
                    ai_w.apply_damage(
                        eid,
                        SLICE_PLAYER_ENTITY_ID,
                        dmg,
                        aosoa,
                        None,
                        events.as_deref_mut(),
                        tick,
                    );
                }
                if self.husks[i].hp <= 0.0 {
                    self.husks[i].alive = false;
                    let p = self.husks[i].pos;
                    aosoa.despawn_entity(eid);
                    if let Some(ai_w) = ai.as_deref_mut() {
                        ai_w.remove_agent(eid);
                    }
                    if (i & 1) == 0 {
                        self.spawn_pickup(aosoa, p);
                    }
                    100
                } else {
                    0
                }
            }
            Target::Turret(i) => {
                let eid = TURRET_ENTITY_BASE + i as u32;
                self.turrets[i].hp -= dmg;
                if let Some(ai_w) = ai.as_deref_mut() {
                    ai_w.apply_damage(
                        eid,
                        SLICE_PLAYER_ENTITY_ID,
                        dmg,
                        aosoa,
                        None,
                        events.as_deref_mut(),
                        tick,
                    );
                }
                if self.turrets[i].hp <= 0.0 {
                    self.turrets[i].alive = false;
                    let p = self.turrets[i].pos;
                    aosoa.despawn_entity(eid);
                    if let Some(ai_w) = ai.as_deref_mut() {
                        ai_w.remove_agent(eid);
                    }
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
                if let Some(ai_w) = ai.as_deref_mut() {
                    ai_w.apply_damage(
                        BOSS_ENTITY_ID,
                        SLICE_PLAYER_ENTITY_ID,
                        eff_dmg,
                        aosoa,
                        None,
                        events,
                        tick,
                    );
                }
                if self.boss.hp <= 0.0 {
                    self.boss.alive = false;
                    aosoa.despawn_entity(BOSS_ENTITY_ID);
                    if let Some(ai_w) = ai {
                        ai_w.remove_agent(BOSS_ENTITY_ID);
                    }
                    2000
                } else {
                    0
                }
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub fn apply_radial_damage(
        &mut self,
        aosoa: &mut AoSoAWorld,
        center: [f32; 3],
        radius: f32,
        dmg: f32,
        mut ai: Option<&mut AiWorld>,
        mut events: Option<&mut GameEventBuffer>,
        tick: u32,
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
                let eid = HUSK_ENTITY_BASE + i as u32;
                h.hp -= dmg;
                if let Some(ai_w) = ai.as_deref_mut() {
                    ai_w.apply_damage(
                        eid,
                        SLICE_PLAYER_ENTITY_ID,
                        dmg,
                        aosoa,
                        None,
                        events.as_deref_mut(),
                        tick,
                    );
                }
                if h.hp <= 0.0 {
                    h.alive = false;
                    aosoa.despawn_entity(eid);
                    if let Some(ai_w) = ai.as_deref_mut() {
                        ai_w.remove_agent(eid);
                    }
                } else if d2 > 1.0e-4 {
                    let inv = 1.0 / d2.sqrt();
                    h.pos[0] = (h.pos[0] + dx * inv * 1.5).clamp(3.8, 30.2);
                    h.pos[2] = (h.pos[2] + dz * inv * 1.5).clamp(-21.0, 13.0);
                }
            }
        }
    }

    /// Advances Husks (using `AiWorld` Context+ORCA / `NavWorld::sample_flow_smooth` + attack tokens),
    /// Turrets (`StaticScene::has_line_of_sight` + lead/aim, preserving Stress difficulty 2 curtain),
    /// Warden Boss (explicit `BossFsmState` & relative `active_ticks` enrage), and HP pickups.
    #[allow(clippy::too_many_arguments)]
    pub fn step(
        &mut self,
        dt: f32,
        _tick: u32,
        player_pos: [f32; 3],
        player_vel: [f32; 3],
        door_open: bool,
        scene: &StaticScene,
        nav: Option<&NavWorld>,
        mut ai: Option<&mut AiWorld>,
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

        // 1. Husks: AiWorld desired velocity (Context Steering + ORCA-lite) / NavWorld::sample_flow_smooth
        //    plus NavGrid wall-sliding and attack-token melee arbitration (no O(N^2) loop!).
        for (i, h) in self.husks.iter_mut().enumerate() {
            if !h.alive {
                continue;
            }
            let eid = HUSK_ENTITY_BASE + i as u32;
            let dx = player_pos[0] - h.pos[0];
            let dz = player_pos[2] - h.pos[2];
            let dist_sq = dx * dx + dz * dz;
            let speed = if door_open { 3.2 } else { 1.0 };

            let mut used_ai_vel = false;
            if let Some(ai_w) = ai.as_deref() {
                let idx = eid as usize;
                if ai_w.factions.mask_ai_active.contains(eid) {
                    let st = ai_w.hot.state[idx];
                    let dv = ai_w.hot.desired_vel(idx);
                    let dv2 = dv[0] * dv[0] + dv[1] * dv[1];
                    if st != AI_STATE_IDLE
                        && (dv2 > 1.0e-4 || (st == AI_STATE_ATTACK && dist_sq < 1.8))
                    {
                        h.vel[0] = dv[0].clamp(-5.0, 5.0);
                        h.vel[1] = dv[1].clamp(-5.0, 5.0);
                        used_ai_vel = true;
                    }
                }
            }

            if !used_ai_vel {
                let (mut gx, mut gz) = (dx, dz);
                if let Some(n) = nav {
                    if n.slot_is_ready(0) {
                        let (code, dir) = n.sample_flow_smooth(0, h.pos[0], h.pos[2]);
                        if code != NAV_WALL
                            && code != NAV_UNREACHED
                            && (code < 8 || code == NAV_AT_GOAL)
                        {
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
                h.vel[0] = (gx * speed).clamp(-5.0, 5.0);
                h.vel[1] = (gz * speed).clamp(-5.0, 5.0);
            }

            let min_x = if door_open { -3.2 } else { 3.8 };
            let mut nx = (h.pos[0] + h.vel[0] * dt).clamp(min_x, 30.2);
            let mut nz = (h.pos[2] + h.vel[1] * dt).clamp(-21.0, 13.0);
            if let Some(n) = nav {
                let w = n.grid.desc.w as usize;
                let passable = |tx: f32, tz: f32| -> bool {
                    n.grid
                        .world_to_cell_raw(tx, tz)
                        .is_some_and(|(ix, iz)| n.grid.cost[iz * w + ix] != NAV_WALL)
                };
                if passable(h.pos[0], h.pos[2]) && !passable(nx, nz) {
                    if passable(nx, h.pos[2]) {
                        nz = h.pos[2];
                    } else if passable(h.pos[0], nz) {
                        nx = h.pos[0];
                    } else {
                        nx = h.pos[0];
                        nz = h.pos[2];
                    }
                }
            }
            h.pos[0] = nx;
            h.pos[2] = nz;

            let yaw = (-h.vel[0]).atan2(-h.vel[1]);
            let (cy, sy) = det_cos_sin(0.5 * yaw);
            let rot = if h.vel[0] * h.vel[0] + h.vel[1] * h.vel[1] > 1.0e-4 {
                [0.0, sy, 0.0, cy]
            } else {
                [0.0, 0.0, 0.0, 1.0]
            };
            aosoa.snapshot_curr_to_prev_single(eid);
            aosoa.write_awake_pose(eid, h.pos, rot, 0.1);

            if dist_sq < 1.15 * 1.15 && h.attack_cd == 0 {
                let token_ok = if let Some(ai_w) = ai.as_deref_mut() {
                    ai_w.factions.tokens.request_token(
                        SLICE_PLAYER_ENTITY_ID,
                        eid,
                        1,
                        1,
                        45,
                        ai_w.budget.attack_tokens,
                    )
                } else {
                    true
                };
                if token_ok {
                    h.attack_cd = 45;
                    summary.melee_damage += 12.0;
                }
            }
            if h.attack_cd > 0 {
                h.attack_cd -= 1;
            }
        }

        // 2. Turrets: LOS-gated lead/aim (preserving Stress difficulty 2 bullet-curtain test!)
        let (fire_period, arms, bullet_speed, ttl) = match self.difficulty {
            0 => (14u32, 3usize, 7.5f32, 160u16),
            2 => (1u32, 16usize, 4.2f32, 220u16),
            3 => (12u32, 3usize, 7.0f32, 150u16),
            _ => (10u32, 3usize, 7.2f32, 180u16),
        };
        for (i, t) in self.turrets.iter_mut().enumerate() {
            if !t.alive || !t.active || !door_open {
                continue;
            }
            if self.difficulty == 2 {
                // Stress difficulty 2: preserve full 16-arm 10k-bullet curtain emitter
                t.angle_rad += 0.095;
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
            } else {
                let muzzle_origin = [t.pos[0], 1.5, t.pos[2]];
                if !scene.has_line_of_sight(muzzle_origin, player_pos) {
                    t.angle_rad += 0.025;
                    if t.fire_cd > 0 {
                        t.fire_cd -= 1;
                    }
                    continue;
                }
                let dx = player_pos[0] - t.pos[0];
                let dz = player_pos[2] - t.pos[2];
                let dist = (dx * dx + dz * dz).sqrt().max(0.1);
                let lead_t = (dist / bullet_speed).min(0.75);
                let aim_x = (player_pos[0] + player_vel[0] * lead_t) - t.pos[0];
                let aim_z = (player_pos[2] + player_vel[2] * lead_t) - t.pos[2];
                t.angle_rad = aim_z.atan2(aim_x);

                let eid = TURRET_ENTITY_BASE + i as u32;
                let (cy, sy) = det_cos_sin(0.5 * (-t.angle_rad));
                aosoa.snapshot_curr_to_prev_single(eid);
                aosoa.write_awake_pose(eid, t.pos, [0.0, sy, 0.0, cy], 0.0);

                if t.fire_cd > 0 {
                    t.fire_cd -= 1;
                    continue;
                }
                t.fire_cd = fire_period.saturating_sub(1);
                let half_fan = 0.22f32;
                let denom = (arms.saturating_sub(1)).max(1) as f32;
                for k in 0..arms {
                    let frac = if arms <= 1 {
                        0.0
                    } else {
                        (k as f32 / denom) * 2.0 - 1.0
                    };
                    let ang = t.angle_rad + frac * half_fan;
                    let (c, s) = det_cos_sin(ang);
                    if !bullets.spawn(
                        aosoa,
                        [t.pos[0] + c * 0.85, 1.5, t.pos[2] + s * 0.85],
                        [c * bullet_speed, 0.0, s * bullet_speed],
                        ttl,
                    ) {
                        break;
                    }
                }
            }
        }

        // 3. Boss Warden: Explicit FSM state (`BossFsmState`) & relative `active_ticks` enrage timer
        if self.boss.active && self.boss.alive {
            self.boss.active_ticks = self.boss.active_ticks.saturating_add(1);
            let hp_frac = self.boss.hp / self.boss.hp_max.max(1.0);
            self.boss.stage = if hp_frac > 0.66 {
                0
            } else if hp_frac > 0.33 {
                1
            } else {
                2
            };
            if self.boss.active_ticks >= BOSS_ENRAGE_ACTIVE_TICKS || self.boss.stage == 2 {
                self.boss.enraged = true;
            }

            let prev_fsm = self.boss.fsm_state;
            self.boss.vent_timer = (self.boss.vent_timer + 1) % 300;
            if self.boss.enraged {
                self.boss.fsm_state = BossFsmState::Enraged as u8;
                self.boss.vulnerable = self.boss.vent_timer < 180;
            } else if self.boss.vent_timer < 180 {
                self.boss.fsm_state = BossFsmState::Venting as u8;
                self.boss.vulnerable = true;
            } else if self.boss.vent_timer < 240 {
                self.boss.fsm_state = BossFsmState::SpiralBarrage as u8;
                self.boss.vulnerable = false;
            } else {
                self.boss.fsm_state = BossFsmState::AimedSalvo as u8;
                self.boss.vulnerable = false;
            }
            if self.boss.fsm_state == prev_fsm {
                self.boss.state_ticks = self.boss.state_ticks.saturating_add(1);
            } else {
                self.boss.state_ticks = 0;
            }

            let spin_speed = if self.boss.enraged { 0.11 } else { 0.07 };
            self.boss.angle_rad += spin_speed;

            let boss_period = if self.difficulty == 2 {
                1
            } else if self.boss.enraged {
                3
            } else {
                5
            };
            if self.boss.active_ticks.is_multiple_of(boss_period) {
                if self.difficulty != 2
                    && self.boss.fsm_state == (BossFsmState::AimedSalvo as u8)
                    && scene
                        .has_line_of_sight([self.boss.pos[0], 1.6, self.boss.pos[2]], player_pos)
                {
                    let dx = player_pos[0] - self.boss.pos[0];
                    let dz = player_pos[2] - self.boss.pos[2];
                    let dist = (dx * dx + dz * dz).sqrt().max(0.1);
                    let b_spd = 8.0f32;
                    let lead_t = (dist / b_spd).min(0.65);
                    let aim_ang = ((player_pos[2] + player_vel[2] * lead_t) - self.boss.pos[2])
                        .atan2((player_pos[0] + player_vel[0] * lead_t) - self.boss.pos[0]);
                    for k in -2..=2 {
                        let ang = aim_ang + (k as f32) * 0.16;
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
                } else {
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
