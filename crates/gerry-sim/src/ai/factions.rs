//! Scalable 50k Faction & Target Registry, Zero-Alloc Spatial Hash Acquisition & Attack Tokens
//! (`ai/factions.rs`).
//!
//! - `AI_MAX_FACTIONS = 64` O(1) bitmask hostility & ally matrices (`[u64; 64]`).
//! - `HiBitSet64` masks (`mask_ai_active`, `mask_targetable`) covering `51,200` entities.
//! - Zero-alloc target acquisition via [`FrameBumpArena`]: dense list scan when `<= 64` targets,
//!   counting-sort `64x64` Target Spatial Hash when `> 64` targets.
//! - Fixed-capacity per-target Attack Token pool (Kung-Fu Circle / Dawe, *Game AI Pro*, ch. 3)
//!   supporting up to `1024` simultaneous targets with priority preemption & TTL timeout release.

use crate::aosoa::{AoSoAWorld, WORLD_MAX_ENTITIES};
use crate::arena::FrameBumpArena;
use crate::hibitset::HiBitSet64;
use gerry_abi::{
    AI_MAX_FACTIONS, AI_RELATION_FRIENDLY, AI_RELATION_HOSTILE, AI_RELATION_NEUTRAL,
};

/// Maximum targets tracked simultaneously in [`AttackTokenPool`] (`1024`).
pub const AI_MAX_TOKEN_TARGETS: usize = 1024;
/// Hash capacity for O(1) `target_idx -> token_slot` lookup (`2048` power-of-two).
const TOKEN_HASH_CAP: usize = 2048;
const TOKEN_HASH_MASK: usize = TOKEN_HASH_CAP - 1;
/// Maximum simultaneous attack-token holders per target (`12`, matching Ultra `attack_tokens`).
pub const MAX_HOLDERS_PER_TARGET: usize = 12;
/// Default attack token lease timeout (`180` ticks = `3.0 s` at 60 Hz).
pub const DEFAULT_ATTACK_TOKEN_TTL_TICKS: u16 = 180;

/// Threshold above which target acquisition switches from dense list scan to `64x64` spatial hash.
pub const DENSE_TARGET_THRESHOLD: usize = 64;
/// Target Spatial Hash grid side (`64 x 64 = 4096` cells, with 1-cell border).
pub const TARGET_HASH_SIDE: usize = 64;
pub const TARGET_HASH_CELLS: usize = TARGET_HASH_SIDE * TARGET_HASH_SIDE;

/// Encodes `f32` into `bf16` (`u16`) deterministically (truncating lower 16 mantissa bits).
#[inline(always)]
pub const fn f32_to_bf16(v: f32) -> u16 {
    (v.to_bits() >> 16) as u16
}

/// Decodes `bf16` (`u16`) back into IEEE-754 `f32`.
#[inline(always)]
pub const fn bf16_to_f32(b: u16) -> f32 {
    f32::from_bits((b as u32) << 16)
}

/// Single attacker slot holding an attack token on a target.
#[repr(C)]
#[derive(Copy, Clone, Debug, Default)]
pub struct AttackTokenHolder {
    pub agent_idx: u16,
    pub cost: u8,
    pub priority: u8,
    pub ttl_ticks: u16,
}

impl AttackTokenHolder {
    #[inline]
    pub const fn empty() -> Self {
        Self {
            agent_idx: u16::MAX,
            cost: 0,
            priority: 0,
            ttl_ticks: 0,
        }
    }

    #[inline(always)]
    pub const fn is_active(&self) -> bool {
        self.agent_idx != u16::MAX && self.cost > 0
    }
}

/// Per-target token budget bucket (`<= 12` active holders).
#[derive(Copy, Clone, Debug)]
pub struct AttackTokenTargetSlot {
    pub target_idx: u32,
    pub max_tokens: u8,
    pub used_tokens: u8,
    pub holder_count: u8,
    pub _pad: u8,
    pub holders: [AttackTokenHolder; MAX_HOLDERS_PER_TARGET],
}

impl AttackTokenTargetSlot {
    #[inline]
    pub const fn empty() -> Self {
        Self {
            target_idx: u32::MAX,
            max_tokens: 0,
            used_tokens: 0,
            holder_count: 0,
            _pad: 0,
            holders: [AttackTokenHolder::empty(); MAX_HOLDERS_PER_TARGET],
        }
    }
}

/// Fixed-capacity Kung-Fu Circle Attack Token arbitration pool (`1024` active targets).
pub struct AttackTokenPool {
    pub slots: [AttackTokenTargetSlot; AI_MAX_TOKEN_TARGETS],
    hash_slot: [u16; TOKEN_HASH_CAP],
    free_stack: [u16; AI_MAX_TOKEN_TARGETS],
    free_len: usize,
    pub total_active_tokens: u32,
    pub active_target_slots: u32,
}

impl AttackTokenPool {
    pub fn reset_in_place(&mut self) {
        self.slots.fill(AttackTokenTargetSlot::empty());
        self.hash_slot.fill(u16::MAX);
        self.free_len = AI_MAX_TOKEN_TARGETS;
        for (i, dst) in self.free_stack.iter_mut().enumerate() {
            *dst = (AI_MAX_TOKEN_TARGETS - 1 - i) as u16;
        }
        self.total_active_tokens = 0;
        self.active_target_slots = 0;
    }

    #[inline(always)]
    const fn hash_target(target_idx: u32) -> usize {
        let h = target_idx.wrapping_mul(0x9E37_79B9);
        ((h >> 16) as usize) & TOKEN_HASH_MASK
    }

    fn find_slot(&self, target_idx: u32) -> Option<usize> {
        let start = Self::hash_target(target_idx);
        for probe in 0..TOKEN_HASH_CAP {
            let bucket = (start + probe) & TOKEN_HASH_MASK;
            let slot_id = self.hash_slot[bucket];
            if slot_id == u16::MAX {
                return None;
            }
            if slot_id != u16::MAX - 1 && self.slots[slot_id as usize].target_idx == target_idx {
                return Some(slot_id as usize);
            }
        }
        None
    }

    fn get_or_alloc_slot(&mut self, target_idx: u32, default_cap: u8) -> Option<usize> {
        if let Some(s) = self.find_slot(target_idx) {
            self.slots[s].max_tokens = default_cap;
            return Some(s);
        }
        if self.free_len == 0 {
            return None;
        }
        let start = Self::hash_target(target_idx);
        let mut insert_bucket = None;
        for probe in 0..TOKEN_HASH_CAP {
            let bucket = (start + probe) & TOKEN_HASH_MASK;
            let s = self.hash_slot[bucket];
            if s == u16::MAX || s == u16::MAX - 1 {
                insert_bucket = Some(bucket);
                break;
            }
        }
        let bucket = insert_bucket?;
        self.free_len -= 1;
        let slot_idx = self.free_stack[self.free_len] as usize;
        self.slots[slot_idx] = AttackTokenTargetSlot {
            target_idx,
            max_tokens: default_cap,
            used_tokens: 0,
            holder_count: 0,
            _pad: 0,
            holders: [AttackTokenHolder::empty(); MAX_HOLDERS_PER_TARGET],
        };
        self.hash_slot[bucket] = slot_idx as u16;
        self.active_target_slots += 1;
        Some(slot_idx)
    }

    fn free_slot_if_empty(&mut self, slot_idx: usize) {
        let slot = &mut self.slots[slot_idx];
        if slot.holder_count > 0 || slot.target_idx == u32::MAX {
            return;
        }
        let target_idx = slot.target_idx;
        *slot = AttackTokenTargetSlot::empty();
        self.active_target_slots = self.active_target_slots.saturating_sub(1);
        if self.free_len < AI_MAX_TOKEN_TARGETS {
            self.free_stack[self.free_len] = slot_idx as u16;
            self.free_len += 1;
        }

        let start = Self::hash_target(target_idx);
        for probe in 0..TOKEN_HASH_CAP {
            let bucket = (start + probe) & TOKEN_HASH_MASK;
            let s = self.hash_slot[bucket];
            if s == u16::MAX {
                break;
            }
            if s as usize == slot_idx {
                self.hash_slot[bucket] = u16::MAX - 1; // Tombstone
                break;
            }
        }
    }

    /// Requests `cost` attack tokens on `target_idx` for `agent_idx` with `priority` and `ttl_ticks`.
    /// Preempts lower-priority holders if needed and returns `true` if granted.
    pub fn request_token(
        &mut self,
        target_idx: u32,
        agent_idx: u32,
        cost: u8,
        priority: u8,
        ttl_ticks: u16,
        global_cap: u32,
    ) -> bool {
        if target_idx as usize >= WORLD_MAX_ENTITIES || agent_idx as usize >= WORLD_MAX_ENTITIES {
            return false;
        }
        let cap = global_cap.clamp(1, u8::MAX as u32) as u8;
        let req_cost = cost.max(1);
        if req_cost > cap {
            return false;
        }
        let Some(slot_idx) = self.get_or_alloc_slot(target_idx, cap) else {
            return false;
        };
        let slot = &mut self.slots[slot_idx];
        let agent_u16 = agent_idx as u16;
        let ttl = ttl_ticks.max(1);

        // Refresh existing token if already held by this agent
        for h in &mut slot.holders {
            if h.agent_idx == agent_u16 {
                h.priority = priority;
                h.ttl_ticks = ttl;
                return true;
            }
        }

        // Preempt lowest-priority holders if budget or holder slots are full
        while (slot.used_tokens.saturating_add(req_cost) > slot.max_tokens
            || (slot.holder_count as usize) >= MAX_HOLDERS_PER_TARGET)
            && slot.holder_count > 0
        {
            let mut victim_pos = None;
            let mut worst_prio = priority;
            for (i, h) in slot.holders.iter().enumerate() {
                if h.is_active() && h.priority < worst_prio {
                    worst_prio = h.priority;
                    victim_pos = Some(i);
                }
            }
            let Some(vi) = victim_pos else {
                return false;
            };
            let removed_cost = slot.holders[vi].cost;
            slot.holders[vi] = AttackTokenHolder::empty();
            slot.used_tokens = slot.used_tokens.saturating_sub(removed_cost);
            slot.holder_count = slot.holder_count.saturating_sub(1);
            self.total_active_tokens = self
                .total_active_tokens
                .saturating_sub(removed_cost as u32);
        }

        if slot.used_tokens.saturating_add(req_cost) > slot.max_tokens {
            return false;
        }
        for h in &mut slot.holders {
            if !h.is_active() {
                *h = AttackTokenHolder {
                    agent_idx: agent_u16,
                    cost: req_cost,
                    priority,
                    ttl_ticks: ttl,
                };
                slot.used_tokens = slot.used_tokens.saturating_add(req_cost);
                slot.holder_count = slot.holder_count.saturating_add(1);
                self.total_active_tokens = self.total_active_tokens.saturating_add(req_cost as u32);
                return true;
            }
        }
        false
    }

    /// Returns `true` if `agent_idx` currently holds a token on `target_idx`.
    #[inline]
    pub fn holds_token(&self, target_idx: u32, agent_idx: u32) -> bool {
        if agent_idx as usize >= WORLD_MAX_ENTITIES {
            return false;
        }
        let Some(slot_idx) = self.find_slot(target_idx) else {
            return false;
        };
        let a = agent_idx as u16;
        self.slots[slot_idx]
            .holders
            .iter()
            .any(|h| h.is_active() && h.agent_idx == a)
    }

    /// Releases any token held by `agent_idx` on `target_idx`.
    pub fn release_token(&mut self, target_idx: u32, agent_idx: u32) {
        if agent_idx as usize >= WORLD_MAX_ENTITIES {
            return;
        }
        let Some(slot_idx) = self.find_slot(target_idx) else {
            return;
        };
        let a = agent_idx as u16;
        let slot = &mut self.slots[slot_idx];
        for h in &mut slot.holders {
            if h.is_active() && h.agent_idx == a {
                let c = h.cost;
                *h = AttackTokenHolder::empty();
                slot.used_tokens = slot.used_tokens.saturating_sub(c);
                slot.holder_count = slot.holder_count.saturating_sub(1);
                self.total_active_tokens = self.total_active_tokens.saturating_sub(c as u32);
                break;
            }
        }
        self.free_slot_if_empty(slot_idx);
    }

    /// Releases all tokens held by `agent_idx` across active targets (called on death/despawn).
    pub fn release_all_for_agent(&mut self, agent_idx: u32) {
        if agent_idx as usize >= WORLD_MAX_ENTITIES || self.active_target_slots == 0 {
            return;
        }
        let a = agent_idx as u16;
        let mut rem = self.active_target_slots;
        for slot_idx in 0..AI_MAX_TOKEN_TARGETS {
            if self.slots[slot_idx].target_idx == u32::MAX {
                continue;
            }
            rem -= 1;
            let slot = &mut self.slots[slot_idx];
            let mut changed = false;
            for h in &mut slot.holders {
                if h.is_active() && h.agent_idx == a {
                    let c = h.cost;
                    *h = AttackTokenHolder::empty();
                    slot.used_tokens = slot.used_tokens.saturating_sub(c);
                    slot.holder_count = slot.holder_count.saturating_sub(1);
                    self.total_active_tokens = self.total_active_tokens.saturating_sub(c as u32);
                    changed = true;
                }
            }
            if changed {
                self.free_slot_if_empty(slot_idx);
            }
            if rem == 0 {
                break;
            }
        }
    }

    /// Releases all tokens targeting `target_idx` (called when target dies/despawns).
    pub fn release_all_for_target(&mut self, target_idx: u32) {
        let Some(slot_idx) = self.find_slot(target_idx) else {
            return;
        };
        let slot = &mut self.slots[slot_idx];
        self.total_active_tokens = self
            .total_active_tokens
            .saturating_sub(slot.used_tokens as u32);
        slot.used_tokens = 0;
        slot.holder_count = 0;
        slot.holders.fill(AttackTokenHolder::empty());
        self.free_slot_if_empty(slot_idx);
    }

    /// Decrements TTL leases once per simulation tick and frees expired tokens.
    pub fn step_timeouts(&mut self) {
        if self.active_target_slots == 0 {
            return;
        }
        let mut rem = self.active_target_slots;
        for slot_idx in 0..AI_MAX_TOKEN_TARGETS {
            if self.slots[slot_idx].target_idx == u32::MAX {
                continue;
            }
            rem -= 1;
            let slot = &mut self.slots[slot_idx];
            let mut freed_any = false;
            for h in &mut slot.holders {
                if h.is_active() {
                    h.ttl_ticks = h.ttl_ticks.saturating_sub(1);
                    if h.ttl_ticks == 0 {
                        let c = h.cost;
                        *h = AttackTokenHolder::empty();
                        slot.used_tokens = slot.used_tokens.saturating_sub(c);
                        slot.holder_count = slot.holder_count.saturating_sub(1);
                        self.total_active_tokens =
                            self.total_active_tokens.saturating_sub(c as u32);
                        freed_any = true;
                    }
                }
            }
            if freed_any && self.slots[slot_idx].holder_count == 0 {
                self.free_slot_if_empty(slot_idx);
            }
            if rem == 0 {
                break;
            }
        }
    }

    /// Count of active tokens currently granted for `target_idx`.
    #[inline]
    pub fn target_used_tokens(&self, target_idx: u32) -> u8 {
        self.find_slot(target_idx)
            .map_or(0, |s| self.slots[s].used_tokens)
    }
}

/// Scalable 64-faction & 51,200-entity targetability registry.
pub struct FactionRegistry {
    pub hostile_masks: [u64; AI_MAX_FACTIONS],
    pub ally_masks: [u64; AI_MAX_FACTIONS],
    pub defined_faction_mask: u64,
    pub mask_ai_active: HiBitSet64,
    pub mask_targetable: HiBitSet64,
    pub target_faction: [u8; WORLD_MAX_ENTITIES],
    pub threat_weight_bf16: [u16; WORLD_MAX_ENTITIES],
    pub tokens: AttackTokenPool,
}

impl FactionRegistry {
    pub fn reset_in_place(&mut self) {
        self.hostile_masks.fill(0);
        self.ally_masks.fill(0);
        for f in 0..AI_MAX_FACTIONS {
            self.ally_masks[f] = 1u64 << f;
        }
        self.defined_faction_mask = 0;
        self.mask_ai_active.clear();
        self.mask_targetable.clear();
        self.target_faction.fill(0);
        self.threat_weight_bf16.fill(f32_to_bf16(1.0));
        self.tokens.reset_in_place();
    }

    #[inline(always)]
    pub fn set_relation(&mut self, faction_a: u8, faction_b: u8, relation: u32, symmetric: bool) {
        let a = (faction_a as usize) & (AI_MAX_FACTIONS - 1);
        let b = (faction_b as usize) & (AI_MAX_FACTIONS - 1);
        self.defined_faction_mask |= (1u64 << a) | (1u64 << b);
        self.apply_relation_one_way(a, b, relation);
        if symmetric && a != b {
            self.apply_relation_one_way(b, a, relation);
        }
    }

    #[inline(always)]
    fn apply_relation_one_way(&mut self, a: usize, b: usize, relation: u32) {
        let bit = 1u64 << b;
        match relation {
            AI_RELATION_HOSTILE => {
                self.hostile_masks[a] |= bit;
                self.ally_masks[a] &= !bit;
            }
            AI_RELATION_FRIENDLY => {
                self.ally_masks[a] |= bit;
                self.hostile_masks[a] &= !bit;
            }
            _ => {
                // AI_RELATION_NEUTRAL
                self.hostile_masks[a] &= !bit;
                self.ally_masks[a] &= !bit;
            }
        }
    }

    #[inline(always)]
    pub const fn relation(&self, a: u8, b: u8) -> u32 {
        let ia = (a as usize) & 63;
        let ib = (b as usize) & 63;
        let bit = 1u64 << ib;
        if (self.hostile_masks[ia] & bit) != 0 {
            AI_RELATION_HOSTILE
        } else if (self.ally_masks[ia] & bit) != 0 {
            AI_RELATION_FRIENDLY
        } else {
            AI_RELATION_NEUTRAL
        }
    }

    #[inline(always)]
    pub const fn is_hostile(&self, a: u8, b: u8) -> bool {
        let ia = (a as usize) & 63;
        let ib = (b as usize) & 63;
        (self.hostile_masks[ia] & (1u64 << ib)) != 0
    }

    #[inline(always)]
    pub const fn is_friendly(&self, a: u8, b: u8) -> bool {
        let ia = (a as usize) & 63;
        let ib = (b as usize) & 63;
        (self.ally_masks[ia] & (1u64 << ib)) != 0
    }

    #[inline(always)]
    pub fn mark_targetable(
        &mut self,
        entity_idx: u32,
        faction: u8,
        targetable: bool,
        threat_weight: f32,
    ) {
        let idx = entity_idx as usize;
        if idx >= WORLD_MAX_ENTITIES {
            return;
        }
        let fac = faction & 0x3F;
        self.defined_faction_mask |= 1u64 << fac;
        if targetable {
            self.target_faction[idx] = fac;
            let safe_w = if threat_weight.is_finite() && threat_weight > 0.0 {
                threat_weight
            } else {
                1.0
            };
            self.threat_weight_bf16[idx] = f32_to_bf16(safe_w);
            self.mask_targetable.insert(entity_idx);
        } else {
            self.mask_targetable.remove(entity_idx);
            self.tokens.release_all_for_target(entity_idx);
        }
    }

    #[inline(always)]
    pub const fn threat_weight(&self, entity_idx: u32) -> f32 {
        let idx = entity_idx as usize;
        if idx >= WORLD_MAX_ENTITIES {
            return 0.0;
        }
        bf16_to_f32(self.threat_weight_bf16[idx])
    }

    #[inline(always)]
    pub const fn defined_faction_count(&self) -> u32 {
        self.defined_faction_mask.count_ones()
    }
}

/// Arena-backed target acceleration structure built once per tick.
pub enum TargetIndex<'a> {
    Empty,
    Dense {
        ids: &'a [u16],
    },
    SpatialHash {
        sorted_ids: &'a [u16],
        cell_start: &'a [u16],
        win_ox: f32,
        win_oz: f32,
        inv_cell: f32,
        hw: usize,
    },
}

impl<'a> TargetIndex<'a> {
    /// Returns the number of `u16` scratch elements needed for `TargetIndex::build_in_slice`.
    pub fn required_scratch_u16(factions: &FactionRegistry) -> usize {
        let total = factions.mask_targetable.len() as usize;
        if total == 0 {
            0
        } else if total <= DENSE_TARGET_THRESHOLD {
            total
        } else {
            TARGET_HASH_CELLS + (TARGET_HASH_CELLS + 2) + total
        }
    }

    /// Builds a zero-allocation target query index inside a caller-owned `u16` scratch slice
    /// (typically split from [`FrameBumpArena`]).
    /// Uses a dense list when `<= 64` targetables exist, or a `64x64` counting-sort
    /// spatial hash when `> 64` targetables exist.
    pub fn build_in_slice(
        scratch: &'a mut [u16],
        factions: &FactionRegistry,
        aosoa: &AoSoAWorld,
        ground_axes: [usize; 2],
    ) -> Self {
        let total = factions.mask_targetable.len() as usize;
        if total == 0 || scratch.len() < Self::required_scratch_u16(factions) {
            return Self::Empty;
        }
        let use_xy = ground_axes[1] == 1;

        if total <= DENSE_TARGET_THRESHOLD {
            let mut len = 0usize;
            factions.mask_targetable.for_each_entity(|eid| {
                if (eid as usize) < WORLD_MAX_ENTITIES && len < total {
                    scratch[len] = eid as u16;
                    len += 1;
                }
            });
            return Self::Dense {
                ids: &scratch[..len],
            };
        }

        // Compute deterministic bounding box of targetables for optimal spatial hash coverage
        let mut min_x = f32::INFINITY;
        let mut max_x = f32::NEG_INFINITY;
        let mut min_z = f32::INFINITY;
        let mut max_z = f32::NEG_INFINITY;
        factions.mask_targetable.for_each_entity(|eid| {
            let idx = eid as usize;
            if idx >= WORLD_MAX_ENTITIES {
                return;
            }
            let c = idx >> 2;
            let l = idx & 3;
            let x = aosoa.bounds[c].curr_px[l];
            let z = if use_xy {
                aosoa.bounds[c].curr_py[l]
            } else {
                aosoa.bounds[c].curr_pz[l]
            };
            if x.is_finite() && z.is_finite() {
                min_x = min_x.min(x);
                max_x = max_x.max(x);
                min_z = min_z.min(z);
                max_z = max_z.max(z);
            }
        });

        if !min_x.is_finite() || !min_z.is_finite() {
            return Self::Empty;
        }

        let interior = (TARGET_HASH_SIDE - 2) as f32;
        let span = (max_x - min_x).max(max_z - min_z).max(124.0);
        let cell_m = (span / interior).clamp(2.0, 32.0);
        let inv_cell = 1.0 / cell_m;
        let cx_mid = 0.5 * (min_x + max_x);
        let cz_mid = 0.5 * (min_z + max_z);
        let half_span = 0.5 * interior * cell_m;
        let win_ox = cx_mid - half_span;
        let win_oz = cz_mid - half_span;

        let (counts, rest) = scratch.split_at_mut(TARGET_HASH_CELLS);
        let (cell_start, sorted_ids_full) = rest.split_at_mut(TARGET_HASH_CELLS + 2);
        counts.fill(0);
        cell_start.fill(0);
        let sorted_ids = &mut sorted_ids_full[..total];

        let max_cell_i = (TARGET_HASH_SIDE as i32) - 1;
        let max_cell_f = max_cell_i as f32;

        // Pass 1: count entities per cell
        factions.mask_targetable.for_each_entity(|eid| {
            let idx = eid as usize;
            if idx >= WORLD_MAX_ENTITIES {
                return;
            }
            let c = idx >> 2;
            let l = idx & 3;
            let x = aosoa.bounds[c].curr_px[l];
            let z = if use_xy {
                aosoa.bounds[c].curr_py[l]
            } else {
                aosoa.bounds[c].curr_pz[l]
            };
            if !x.is_finite() || !z.is_finite() {
                return;
            }
            let gx = (((x - win_ox) * inv_cell + 1.0).clamp(0.0, max_cell_f) as i32)
                .clamp(0, max_cell_i) as usize;
            let gz = (((z - win_oz) * inv_cell + 1.0).clamp(0.0, max_cell_f) as i32)
                .clamp(0, max_cell_i) as usize;
            let cell = gz * TARGET_HASH_SIDE + gx;
            counts[cell] = counts[cell].saturating_add(1);
        });

        // Prefix sum
        let mut running = 0u16;
        for cell in 0..TARGET_HASH_CELLS {
            cell_start[cell] = running;
            running = running.saturating_add(counts[cell]);
            counts[cell] = cell_start[cell];
        }
        cell_start[TARGET_HASH_CELLS] = running;
        cell_start[TARGET_HASH_CELLS + 1] = running;

        // Pass 2: scatter into `sorted_ids`
        factions.mask_targetable.for_each_entity(|eid| {
            let idx = eid as usize;
            if idx >= WORLD_MAX_ENTITIES {
                return;
            }
            let c = idx >> 2;
            let l = idx & 3;
            let x = aosoa.bounds[c].curr_px[l];
            let z = if use_xy {
                aosoa.bounds[c].curr_py[l]
            } else {
                aosoa.bounds[c].curr_pz[l]
            };
            if !x.is_finite() || !z.is_finite() {
                return;
            }
            let gx = (((x - win_ox) * inv_cell + 1.0).clamp(0.0, max_cell_f) as i32)
                .clamp(0, max_cell_i) as usize;
            let gz = (((z - win_oz) * inv_cell + 1.0).clamp(0.0, max_cell_f) as i32)
                .clamp(0, max_cell_i) as usize;
            let cell = gz * TARGET_HASH_SIDE + gx;
            let dst = counts[cell] as usize;
            if dst < total {
                sorted_ids[dst] = eid as u16;
                counts[cell] = counts[cell].saturating_add(1);
            }
        });

        Self::SpatialHash {
            sorted_ids,
            cell_start,
            win_ox,
            win_oz,
            inv_cell,
            hw: TARGET_HASH_SIDE,
        }
    }

    /// Convenience wrapper allocating directly from `arena`.
    pub fn build_in_arena(
        arena: &'a mut FrameBumpArena,
        factions: &FactionRegistry,
        aosoa: &AoSoAWorld,
        ground_axes: [usize; 2],
    ) -> Self {
        let need = Self::required_scratch_u16(factions);
        if need == 0 {
            return Self::Empty;
        }
        let Some(scratch) = arena.alloc_slice_fill::<u16>(need, 0) else {
            return Self::Empty;
        };
        Self::build_in_slice(scratch, factions, aosoa, ground_axes)
    }

    /// Visits every candidate target index overlapping the ground circle `(x, z, radius)`
    /// in deterministic order.
    #[inline]
    pub fn for_each_in_radius(&self, x: f32, z: f32, radius: f32, mut f: impl FnMut(u32)) {
        match *self {
            Self::Empty => {}
            Self::Dense { ids } => {
                for &id in ids {
                    f(id as u32);
                }
            }
            Self::SpatialHash {
                sorted_ids,
                cell_start,
                win_ox,
                win_oz,
                inv_cell,
                hw,
            } => {
                let max_c = (hw as i32) - 1;
                let max_f = max_c as f32;
                let r = radius.max(0.0);
                let x0 = ((((x - r - win_ox) * inv_cell + 1.0).floor()).clamp(0.0, max_f) as i32)
                    .clamp(0, max_c) as usize;
                let x1 = ((((x + r - win_ox) * inv_cell + 1.0).ceil()).clamp(0.0, max_f) as i32)
                    .clamp(0, max_c) as usize;
                let z0 = ((((z - r - win_oz) * inv_cell + 1.0).floor()).clamp(0.0, max_f) as i32)
                    .clamp(0, max_c) as usize;
                let z1 = ((((z + r - win_oz) * inv_cell + 1.0).ceil()).clamp(0.0, max_f) as i32)
                    .clamp(0, max_c) as usize;

                for cz in z0..=z1 {
                    let row_start = cell_start[cz * hw + x0] as usize;
                    let row_end = cell_start[cz * hw + x1 + 1] as usize;
                    let end = row_end.min(sorted_ids.len());
                    if row_start < end {
                        for &id in &sorted_ids[row_start..end] {
                            f(id as u32);
                        }
                    }
                }
            }
        }
    }
}
