//! AI Archetype Definitions & Weapon/Attack Pattern Parameters (`ai/archetype.rs`).

use gerry_abi::{
    AI_BRAIN_BEHAVIOR_TREE, AI_BRAIN_CROWD_FSM, AI_BRAIN_FSM, AI_BRAIN_NONE, AI_BRAIN_UTILITY,
    AI_DEF_FIELD_ATTACK_COOLDOWN_TICKS, AI_DEF_FIELD_ATTACK_RANGE, AI_DEF_FIELD_ATTACK_TOKEN_COST,
    AI_DEF_FIELD_BRAIN_KIND, AI_DEF_FIELD_FLAGS, AI_DEF_FIELD_FORGET_TTL_TICKS,
    AI_DEF_FIELD_HEARING_RANGE, AI_DEF_FIELD_MAX_HP, AI_DEF_FIELD_MOVE_SPEED,
    AI_DEF_FIELD_PREFERRED_RANGE, AI_DEF_FIELD_SEPARATION_RADIUS, AI_DEF_FIELD_SIGHT_FOV_COS,
    AI_DEF_FIELD_SIGHT_RANGE, AI_DEF_FIELD_STRAFE_WEIGHT, AI_DEF_FIELD_TACTICAL_COOLDOWN_TICKS,
    AI_MAX_ARCHETYPES,
};

/// Attack delivery pattern discriminant stored on [`AgentDef`].
pub const ATTACK_PATTERN_MELEE: u8 = 0;
pub const ATTACK_PATTERN_RANGED_SINGLE: u8 = 1;
pub const ATTACK_PATTERN_BURST: u8 = 2;
pub const ATTACK_PATTERN_AREA: u8 = 3;

/// Archetype behavior flags (`AgentDef::flags`).
pub const ARCHETYPE_FLAG_CAN_FLEE: u32 = 1 << 0;
pub const ARCHETYPE_FLAG_CAN_COVER: u32 = 1 << 1;
pub const ARCHETYPE_FLAG_CAN_FLANK: u32 = 1 << 2;
pub const ARCHETYPE_FLAG_PERIPHERAL_SENSE: u32 = 1 << 3;
pub const ARCHETYPE_FLAG_ALERT_ON_HIT: u32 = 1 << 4;

/// Static definition for an AI archetype (`<= 64` per world).
#[derive(Copy, Clone, Debug, PartialEq)]
pub struct AgentDef {
    pub brain_kind: u8,
    pub attack_pattern: u8,
    pub burst_count: u8,
    pub attack_token_cost: u8,
    pub move_speed: f32,
    pub sight_range: f32,
    pub sight_fov_cos: f32,
    pub hearing_range: f32,
    pub peripheral_radius: f32,
    pub attack_range: f32,
    pub preferred_range: f32,
    pub max_hp: f32,
    pub attack_damage: f32,
    pub separation_radius: f32,
    pub strafe_weight: f32,
    pub attack_cooldown_ticks: u16,
    pub attack_windup_ticks: u16,
    pub forget_ttl_ticks: u16,
    pub tactical_cooldown_ticks: u16,
    pub flags: u32,
}

impl AgentDef {
    /// Canonical default melee archetype.
    #[inline]
    pub const fn default_melee() -> Self {
        Self {
            brain_kind: AI_BRAIN_CROWD_FSM,
            attack_pattern: ATTACK_PATTERN_MELEE,
            burst_count: 1,
            attack_token_cost: 1,
            move_speed: 5.5,
            sight_range: 24.0,
            sight_fov_cos: 0.25, // ~151 deg total horizontal cone
            hearing_range: 18.0,
            peripheral_radius: 2.75,
            attack_range: 2.1,
            preferred_range: 1.6,
            max_hp: 100.0,
            attack_damage: 15.0,
            separation_radius: 1.15,
            strafe_weight: 0.25,
            attack_cooldown_ticks: 45,
            attack_windup_ticks: 10,
            forget_ttl_ticks: 300,
            tactical_cooldown_ticks: 45,
            flags: ARCHETYPE_FLAG_PERIPHERAL_SENSE | ARCHETYPE_FLAG_ALERT_ON_HIT,
        }
    }

    /// Preset ranged skirmisher archetype (prefers cover/flank and standoff distance).
    #[inline]
    pub const fn ranged_skirmisher() -> Self {
        Self {
            brain_kind: AI_BRAIN_UTILITY,
            attack_pattern: ATTACK_PATTERN_RANGED_SINGLE,
            burst_count: 1,
            attack_token_cost: 1,
            move_speed: 4.8,
            sight_range: 34.0,
            sight_fov_cos: 0.35,
            hearing_range: 22.0,
            peripheral_radius: 3.0,
            attack_range: 22.0,
            preferred_range: 14.0,
            max_hp: 85.0,
            attack_damage: 12.0,
            separation_radius: 1.25,
            strafe_weight: 0.60,
            attack_cooldown_ticks: 60,
            attack_windup_ticks: 14,
            forget_ttl_ticks: 360,
            tactical_cooldown_ticks: 36,
            flags: ARCHETYPE_FLAG_CAN_FLEE
                | ARCHETYPE_FLAG_CAN_COVER
                | ARCHETYPE_FLAG_CAN_FLANK
                | ARCHETYPE_FLAG_PERIPHERAL_SENSE
                | ARCHETYPE_FLAG_ALERT_ON_HIT,
        }
    }

    /// Preset heavy elite / boss-tier Behavior Tree archetype.
    #[inline]
    pub const fn tactical_leader() -> Self {
        Self {
            brain_kind: AI_BRAIN_BEHAVIOR_TREE,
            attack_pattern: ATTACK_PATTERN_BURST,
            burst_count: 3,
            attack_token_cost: 2,
            move_speed: 5.0,
            sight_range: 36.0,
            sight_fov_cos: 0.15,
            hearing_range: 28.0,
            peripheral_radius: 4.0,
            attack_range: 18.0,
            preferred_range: 10.0,
            max_hp: 250.0,
            attack_damage: 22.0,
            separation_radius: 1.4,
            strafe_weight: 0.45,
            attack_cooldown_ticks: 50,
            attack_windup_ticks: 12,
            forget_ttl_ticks: 420,
            tactical_cooldown_ticks: 30,
            flags: ARCHETYPE_FLAG_CAN_COVER
                | ARCHETYPE_FLAG_CAN_FLANK
                | ARCHETYPE_FLAG_PERIPHERAL_SENSE
                | ARCHETYPE_FLAG_ALERT_ON_HIT,
        }
    }

    /// Sanitizes all float and integer fields against NaN/Inf/degenerate values.
    #[inline]
    pub fn sanitized(mut self) -> Self {
        if self.brain_kind > AI_BRAIN_BEHAVIOR_TREE {
            self.brain_kind = AI_BRAIN_NONE;
        }
        let sane_pos = |v: f32, fb: f32| {
            if v.is_finite() && v > 0.0 {
                v
            } else {
                fb
            }
        };
        let sane_nonneg = |v: f32, fb: f32| {
            if v.is_finite() && v >= 0.0 {
                v
            } else {
                fb
            }
        };
        self.move_speed = sane_nonneg(self.move_speed, 5.5).min(40.0);
        self.sight_range = sane_nonneg(self.sight_range, 24.0).min(256.0);
        self.sight_fov_cos = if self.sight_fov_cos.is_finite() {
            self.sight_fov_cos.clamp(-1.0, 1.0)
        } else {
            0.25
        };
        self.hearing_range = sane_nonneg(self.hearing_range, 18.0).min(256.0);
        self.peripheral_radius = sane_nonneg(self.peripheral_radius, 2.5).min(32.0);
        self.attack_range = sane_nonneg(self.attack_range, 2.1).min(256.0);
        self.preferred_range =
            sane_nonneg(self.preferred_range, 1.6).min(self.attack_range.max(1.6));
        self.max_hp = sane_pos(self.max_hp, 100.0).min(1.0e6);
        self.attack_damage = sane_nonneg(self.attack_damage, 15.0).min(1.0e5);
        self.separation_radius = sane_pos(self.separation_radius, 1.15).min(8.0);
        self.strafe_weight = sane_nonneg(self.strafe_weight, 0.25).min(2.0);
        self.attack_token_cost = self.attack_token_cost.max(1);
        self.burst_count = self.burst_count.max(1);
        self.attack_cooldown_ticks = self.attack_cooldown_ticks.max(1);
        self.forget_ttl_ticks = self.forget_ttl_ticks.max(1);
        self.tactical_cooldown_ticks = self.tactical_cooldown_ticks.max(1);
        self
    }
}

impl Default for AgentDef {
    #[inline]
    fn default() -> Self {
        Self::default_melee()
    }
}

/// Fixed-capacity (`64`) archetype table indexed by `archetype_id` (`0..64`).
pub struct AgentDefTable {
    defs: [AgentDef; AI_MAX_ARCHETYPES],
    defined_mask: u64,
}

impl Default for AgentDefTable {
    #[inline]
    fn default() -> Self {
        Self::new()
    }
}

impl AgentDefTable {
    #[inline]
    pub const fn new() -> Self {
        Self {
            defs: [AgentDef::default_melee(); AI_MAX_ARCHETYPES],
            defined_mask: 1,
        }
    }

    pub fn reset_in_place(&mut self) {
        self.defs.fill(AgentDef::default_melee());
        self.defs[1] = AgentDef {
            brain_kind: AI_BRAIN_FSM,
            ..AgentDef::default_melee()
        };
        self.defs[2] = AgentDef::ranged_skirmisher();
        self.defs[3] = AgentDef::tactical_leader();
        self.defined_mask = 0b1111;
    }

    #[inline(always)]
    pub const fn get(&self, archetype_id: u8) -> &AgentDef {
        let idx = (archetype_id as usize) & (AI_MAX_ARCHETYPES - 1);
        &self.defs[idx]
    }

    #[inline]
    pub fn set_def(&mut self, archetype_id: u8, def: AgentDef) -> bool {
        let idx = archetype_id as usize;
        if idx >= AI_MAX_ARCHETYPES {
            return false;
        }
        self.defs[idx] = def.sanitized();
        self.defined_mask |= 1u64 << idx;
        true
    }

    /// Updates a single `AI_DEF_FIELD_*` field from raw 32-bit command bits.
    pub fn set_field(&mut self, archetype_id: u8, field: u32, bits: u32) -> bool {
        let idx = archetype_id as usize;
        if idx >= AI_MAX_ARCHETYPES {
            return false;
        }
        let mut d = self.defs[idx];
        match field {
            AI_DEF_FIELD_BRAIN_KIND => d.brain_kind = (bits & 0xFF) as u8,
            AI_DEF_FIELD_MOVE_SPEED => d.move_speed = f32::from_bits(bits),
            AI_DEF_FIELD_SIGHT_RANGE => d.sight_range = f32::from_bits(bits),
            AI_DEF_FIELD_SIGHT_FOV_COS => d.sight_fov_cos = f32::from_bits(bits),
            AI_DEF_FIELD_HEARING_RANGE => d.hearing_range = f32::from_bits(bits),
            AI_DEF_FIELD_ATTACK_RANGE => d.attack_range = f32::from_bits(bits),
            AI_DEF_FIELD_ATTACK_COOLDOWN_TICKS => {
                d.attack_cooldown_ticks = bits.clamp(1, u16::MAX as u32) as u16;
            }
            AI_DEF_FIELD_MAX_HP => d.max_hp = f32::from_bits(bits),
            AI_DEF_FIELD_PREFERRED_RANGE => d.preferred_range = f32::from_bits(bits),
            AI_DEF_FIELD_FLAGS => d.flags = bits,
            AI_DEF_FIELD_ATTACK_TOKEN_COST => {
                d.attack_token_cost = bits.clamp(1, u8::MAX as u32) as u8;
            }
            AI_DEF_FIELD_STRAFE_WEIGHT => d.strafe_weight = f32::from_bits(bits),
            AI_DEF_FIELD_SEPARATION_RADIUS => d.separation_radius = f32::from_bits(bits),
            AI_DEF_FIELD_TACTICAL_COOLDOWN_TICKS => {
                d.tactical_cooldown_ticks = bits.clamp(1, u16::MAX as u32) as u16;
            }
            AI_DEF_FIELD_FORGET_TTL_TICKS => {
                d.forget_ttl_ticks = bits.clamp(1, u16::MAX as u32) as u16;
            }
            _ => return false,
        }
        self.defs[idx] = d.sanitized();
        self.defined_mask |= 1u64 << idx;
        true
    }

    #[inline(always)]
    pub const fn defined_count(&self) -> u32 {
        self.defined_mask.count_ones()
    }
}
