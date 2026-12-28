//! Hot/Cold SoA Blackboard (`ai/blackboard.rs`).
//!
//! Splits compact hot arrays across all `51,200` entities (`HotAgentArrays`) from rich cognitive
//! state (`RichAgentPool`, `MAX_RICH_AGENTS = 2048` indexed by `rich_slot: [u16; 51_200]`) so
//! `Box<AiWorld>` stays well under the `2.6 MiB` (`2_750_000 B`) memory budget.

use crate::aosoa::WORLD_MAX_ENTITIES;
use gerry_abi::{AI_BRAIN_NONE, AI_LOD_AUTO, AI_LOD_CROWD, GAME_NONE_ENTITY};

/// Maximum rich cognitive agents with full memory, BT stack, utility momentum & A* path cache.
pub const MAX_RICH_AGENTS: usize = 2048;
/// Sentinel indicating an entity has no allocated slot in [`RichAgentPool`].
pub const NO_RICH_SLOT: u16 = u16::MAX;
/// Sentinel indicating an entity does not follow a `NavWorld` flow-field slot (`0..4`).
pub const NO_NAV_SLOT: u8 = 0x0F;
/// Maximum waypoints cached in each rich agent's local Theta*/A* path cache.
pub const RICH_ASTAR_MAX_WAYPOINTS: usize = 8;
/// Maximum Behavior Tree call-stack depth inside [`RichAgentData`].
pub const BT_MAX_STACK_DEPTH: usize = 4;
/// Maximum utility action scores tracked for momentum / telemetry.
pub const UTILITY_MAX_ACTIONS: usize = 6;

// Canonical AI FSM / Brain state discriminants (`u8`).
pub const AI_STATE_IDLE: u8 = 0;
pub const AI_STATE_PATROL: u8 = 1;
pub const AI_STATE_INVESTIGATE: u8 = 2;
pub const AI_STATE_CHASE: u8 = 3;
pub const AI_STATE_ATTACK: u8 = 4;
pub const AI_STATE_FLEE: u8 = 5;
pub const AI_STATE_COVER: u8 = 6;
pub const AI_STATE_FLANK: u8 = 7;
pub const AI_STATE_RETURN_HOME: u8 = 8;
pub const AI_STATE_DEAD: u8 = 9;

// `RichAgentData::mem_flags` bitmasks.
pub const RICH_MEM_HAS_LOS: u16 = 1 << 0;
pub const RICH_MEM_TLS_VALID: u16 = 1 << 1;
pub const RICH_MEM_LKP_VALID: u16 = 1 << 2;
pub const RICH_MEM_NOISE_VALID: u16 = 1 << 3;
pub const RICH_MEM_TACTICAL_VALID: u16 = 1 << 4;
pub const RICH_MEM_HOME_VALID: u16 = 1 << 5;
pub const RICH_MEM_BT_INTERRUPTED: u16 = 1 << 6;
pub const RICH_MEM_ATTACK_WINDUP: u16 = 1 << 7;
pub const RICH_MEM_MAX_HP_OVERRIDDEN: u16 = 1 << 8;

/// Resumable A* / Theta* request status stored in [`RichAgentData::astar_state`].
pub const ASTAR_STATUS_NONE: u8 = 0;
pub const ASTAR_STATUS_PENDING: u8 = 1;
pub const ASTAR_STATUS_READY: u8 = 2;
pub const ASTAR_STATUS_FAILED: u8 = 3;

/// Fixed-point Q8.8 velocity scale (`1 / 256 m/s`, `±127.996 m/s`).
const VEL_Q_SCALE: f32 = 256.0;
const INV_VEL_Q_SCALE: f32 = 1.0 / 256.0;

/// Hot per-entity arrays covering all `51,200` AoSoA entity slots (`~1.32 MiB`).
pub struct HotAgentArrays {
    pub state: [u8; WORLD_MAX_ENTITIES],
    pub prev_state: [u8; WORLD_MAX_ENTITIES],
    /// Bits `0..2`: effective `AI_LOD_*` (`0..=3`); bits `4..8`: `lod_override` (`0..=3` or `0x0F` auto).
    pub lod_meta: [u8; WORLD_MAX_ENTITIES],
    /// Bits `0..4`: `AI_BRAIN_*`; bits `4..8`: `nav_slot` (`0..3` or `NO_NAV_SLOT = 0x0F`).
    pub brain_nav: [u8; WORLD_MAX_ENTITIES],
    pub archetype: [u8; WORLD_MAX_ENTITIES],
    pub faction: [u8; WORLD_MAX_ENTITIES],
    pub flags: [u8; WORLD_MAX_ENTITIES],
    pub state_timer: [u16; WORLD_MAX_ENTITIES],
    pub attack_cd: [u16; WORLD_MAX_ENTITIES],
    pub rich_slot: [u16; WORLD_MAX_ENTITIES],
    pub target_handle: [u32; WORLD_MAX_ENTITIES],
    pub hp: [f32; WORLD_MAX_ENTITIES],
    pub desired_vel_q: [[i16; 2]; WORLD_MAX_ENTITIES],
}

impl HotAgentArrays {
    pub fn reset_in_place(&mut self) {
        self.state.fill(AI_STATE_IDLE);
        self.prev_state.fill(AI_STATE_IDLE);
        self.lod_meta.fill((0x0F << 4) | AI_LOD_CROWD);
        self.brain_nav.fill((NO_NAV_SLOT << 4) | AI_BRAIN_NONE);
        self.archetype.fill(0);
        self.faction.fill(0);
        self.flags.fill(0);
        self.state_timer.fill(0);
        self.attack_cd.fill(0);
        self.rich_slot.fill(NO_RICH_SLOT);
        self.target_handle.fill(GAME_NONE_ENTITY);
        self.hp.fill(100.0);
        self.desired_vel_q.fill([0, 0]);
    }

    #[inline(always)]
    pub const fn brain_kind(&self, idx: usize) -> u8 {
        self.brain_nav[idx] & 0x0F
    }

    #[inline(always)]
    pub fn set_brain_kind(&mut self, idx: usize, brain: u8) {
        self.brain_nav[idx] = (self.brain_nav[idx] & 0xF0) | (brain & 0x0F);
    }

    #[inline(always)]
    pub const fn nav_slot(&self, idx: usize) -> Option<u8> {
        let s = (self.brain_nav[idx] >> 4) & 0x0F;
        if s < 4 {
            Some(s)
        } else {
            None
        }
    }

    #[inline(always)]
    pub fn set_nav_slot(&mut self, idx: usize, slot: Option<u8>) {
        let code = match slot {
            Some(s) if s < 4 => s,
            _ => NO_NAV_SLOT,
        };
        self.brain_nav[idx] = (self.brain_nav[idx] & 0x0F) | (code << 4);
    }

    #[inline(always)]
    pub const fn lod_tier(&self, idx: usize) -> u8 {
        self.lod_meta[idx] & 0x03
    }

    #[inline(always)]
    pub fn set_lod_tier(&mut self, idx: usize, lod: u8) {
        self.lod_meta[idx] = (self.lod_meta[idx] & 0xF0) | (lod & 0x03);
    }

    #[inline(always)]
    pub const fn lod_override(&self, idx: usize) -> u16 {
        let raw = (self.lod_meta[idx] >> 4) & 0x0F;
        if raw < 4 {
            raw as u16
        } else {
            AI_LOD_AUTO
        }
    }

    #[inline(always)]
    pub fn set_lod_override(&mut self, idx: usize, lod_or_auto: u16) {
        let code = if lod_or_auto < 4 {
            lod_or_auto as u8
        } else {
            0x0F
        };
        self.lod_meta[idx] = (self.lod_meta[idx] & 0x0F) | (code << 4);
    }

    #[inline(always)]
    pub fn desired_vel(&self, idx: usize) -> [f32; 2] {
        let q = self.desired_vel_q[idx];
        [
            (q[0] as f32) * INV_VEL_Q_SCALE,
            (q[1] as f32) * INV_VEL_Q_SCALE,
        ]
    }

    #[inline(always)]
    pub fn set_desired_vel(&mut self, idx: usize, vx: f32, vz: f32) {
        let qx = if vx.is_finite() {
            (vx * VEL_Q_SCALE).clamp(-32767.0, 32767.0) as i16
        } else {
            0
        };
        let qz = if vz.is_finite() {
            (vz * VEL_Q_SCALE).clamp(-32767.0, 32767.0) as i16
        } else {
            0
        };
        self.desired_vel_q[idx] = [qx, qz];
    }

    #[inline]
    pub fn clear_entity(&mut self, idx: usize) {
        if idx >= WORLD_MAX_ENTITIES {
            return;
        }
        self.state[idx] = AI_STATE_IDLE;
        self.prev_state[idx] = AI_STATE_IDLE;
        self.lod_meta[idx] = (0x0F << 4) | AI_LOD_CROWD;
        self.brain_nav[idx] = (NO_NAV_SLOT << 4) | AI_BRAIN_NONE;
        self.archetype[idx] = 0;
        self.faction[idx] = 0;
        self.flags[idx] = 0;
        self.state_timer[idx] = 0;
        self.attack_cd[idx] = 0;
        self.rich_slot[idx] = NO_RICH_SLOT;
        self.target_handle[idx] = GAME_NONE_ENTITY;
        self.hp[idx] = 0.0;
        self.desired_vel_q[idx] = [0, 0];
    }
}

/// Cold/Rich cognitive state allocated only for high-tier agents (`<= 2048`).
#[derive(Copy, Clone, Debug)]
pub struct RichAgentData {
    pub entity_idx: u32,
    pub lkp_pos: [f32; 3],
    pub lkp_tick: u32,
    pub tls_pos: [f32; 3],
    pub tls_tick: u32,
    pub home_pos: [f32; 3],
    pub leash_radius: f32,
    pub noise_pos: [f32; 3],
    pub noise_tick: u32,
    pub noise_kind: u16,
    pub mem_flags: u16,
    pub tactical_pos: [f32; 3],
    pub tactical_query_kind: u16,
    pub tactical_cooldown: u16,
    pub tactical_req_id: u32,
    pub forget_ttl_ticks: u16,
    pub attack_windup_ticks: u16,
    pub last_los_tick: u32,
    pub max_hp_override: f32,
    // Event-driven Behavior Tree active cursor (no root traversal every tick)
    pub bt_active_node: u16,
    pub bt_stack: [u16; BT_MAX_STACK_DEPTH],
    pub bt_sp: u8,
    pub bt_tree_id: u8,
    pub bt_wait_ticks: u16,
    pub bt_status: u8,
    // Utility AI (IAUS) decision momentum & last action scores
    pub utility_last_action: u8,
    pub utility_momentum_ticks: u16,
    pub utility_scores: [f32; UTILITY_MAX_ACTIONS],
    // Resumable Grid A* / Theta* local waypoint cache
    pub astar_waypoints: [[f32; 2]; RICH_ASTAR_MAX_WAYPOINTS],
    pub astar_goal: [f32; 2],
    pub astar_wp_count: u8,
    pub astar_wp_cursor: u8,
    pub astar_state: u8,
    pub stuck_ticks: u8,
}

impl RichAgentData {
    #[inline]
    pub const fn zeroed() -> Self {
        Self {
            entity_idx: u32::MAX,
            lkp_pos: [0.0; 3],
            lkp_tick: 0,
            tls_pos: [0.0; 3],
            tls_tick: 0,
            home_pos: [0.0; 3],
            leash_radius: 0.0,
            noise_pos: [0.0; 3],
            noise_tick: 0,
            noise_kind: 0,
            mem_flags: 0,
            tactical_pos: [0.0; 3],
            tactical_query_kind: 0,
            tactical_cooldown: 0,
            tactical_req_id: 0,
            forget_ttl_ticks: 0,
            attack_windup_ticks: 0,
            last_los_tick: 0,
            max_hp_override: 0.0,
            bt_active_node: 0,
            bt_stack: [0; BT_MAX_STACK_DEPTH],
            bt_sp: 0,
            bt_tree_id: 0,
            bt_wait_ticks: 0,
            bt_status: 0,
            utility_last_action: 0,
            utility_momentum_ticks: 0,
            utility_scores: [0.0; UTILITY_MAX_ACTIONS],
            astar_waypoints: [[0.0; 2]; RICH_ASTAR_MAX_WAYPOINTS],
            astar_goal: [0.0; 2],
            astar_wp_count: 0,
            astar_wp_cursor: 0,
            astar_state: ASTAR_STATUS_NONE,
            stuck_ticks: 0,
        }
    }

    #[inline]
    pub fn reset_for(&mut self, entity_idx: u32, home_pos: [f32; 3], leash_radius: f32) {
        *self = Self::zeroed();
        self.entity_idx = entity_idx;
        if home_pos[0].is_finite() && home_pos[1].is_finite() && home_pos[2].is_finite() {
            self.home_pos = home_pos;
            self.leash_radius = if leash_radius.is_finite() && leash_radius > 0.0 {
                leash_radius
            } else {
                0.0
            };
            self.mem_flags |= RICH_MEM_HOME_VALID;
        }
    }
}

/// Fixed-capacity pool of `2048` [`RichAgentData`] slots (`~512 KiB`).
pub struct RichAgentPool {
    pub entries: [RichAgentData; MAX_RICH_AGENTS],
    free_stack: [u16; MAX_RICH_AGENTS],
    free_len: usize,
}

impl RichAgentPool {
    pub fn reset_in_place(&mut self) {
        self.entries.fill(RichAgentData::zeroed());
        self.free_len = MAX_RICH_AGENTS;
        for (i, dst) in self.free_stack.iter_mut().enumerate() {
            *dst = (MAX_RICH_AGENTS - 1 - i) as u16;
        }
    }

    #[inline]
    pub const fn used_count(&self) -> usize {
        MAX_RICH_AGENTS - self.free_len
    }

    #[inline]
    pub fn alloc(&mut self, entity_idx: u32, home_pos: [f32; 3], leash_radius: f32) -> Option<u16> {
        if self.free_len == 0 {
            return None;
        }
        self.free_len -= 1;
        let slot = self.free_stack[self.free_len];
        self.entries[slot as usize].reset_for(entity_idx, home_pos, leash_radius);
        Some(slot)
    }

    #[inline]
    pub fn free(&mut self, slot: u16) {
        let s = slot as usize;
        if s >= MAX_RICH_AGENTS || self.entries[s].entity_idx == u32::MAX {
            return;
        }
        self.entries[s] = RichAgentData::zeroed();
        if self.free_len < MAX_RICH_AGENTS {
            self.free_stack[self.free_len] = slot;
            self.free_len += 1;
        }
    }

    #[inline(always)]
    pub fn get(&self, slot: u16) -> Option<&RichAgentData> {
        let s = slot as usize;
        if s < MAX_RICH_AGENTS && self.entries[s].entity_idx != u32::MAX {
            Some(&self.entries[s])
        } else {
            None
        }
    }

    #[inline(always)]
    pub fn get_mut(&mut self, slot: u16) -> Option<&mut RichAgentData> {
        let s = slot as usize;
        if s < MAX_RICH_AGENTS && self.entries[s].entity_idx != u32::MAX {
            Some(&mut self.entries[s])
        } else {
            None
        }
    }
}
