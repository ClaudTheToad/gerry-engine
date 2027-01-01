//! Generational Entity Handle Registry & Tier-A Physics Pool Slot Binding (`EntityRegistry`).
//!
//! Heap-allocated on demand (`Option<Box<EntityRegistry>>` on `WorldSimulation`) so legacy Stress
//! mode (`sim_init()` / `mode = 0`) pays `0 B` `.bss` and `0 B` heap, preserving the fixed
//! `32 MiB` Wasm linear memory ceiling.

use crate::ai::AiWorld;
use crate::aosoa::{AoSoAWorld, WORLD_MAX_ENTITIES};
use crate::hierarchy::TransformHierarchy;
use crate::nav::NavWorld;
use crate::physics::PhysicsBackend;
use gerry_abi::GAME_NONE_ENTITY;

/// Maximum Tier-A pooled rigid bodies tracked per `EntityRegistry` (`>= 10_000` Stress max).
pub const MAX_ENTITY_BODY_POOL: usize = 16_384;
const ALIVE_BITSET_WORDS: usize = WORLD_MAX_ENTITIES / 64;
const INVALID_BODY_SLOT: u16 = u16::MAX;

/// Encodes `(index, generation)` into a packed generational `Entity` handle (`u32`).
#[inline(always)]
pub const fn encode_entity_handle(index: u16, gen: u16) -> u32 {
    ((gen as u32) << 16) | (index as u32)
}

/// Decodes a packed generational `Entity` handle into `(index, generation)`.
#[inline(always)]
pub const fn decode_entity_handle(handle: u32) -> (u16, u16) {
    ((handle & 0xFFFF) as u16, (handle >> 16) as u16)
}

/// Fixed-capacity zero-steady-state-allocation generational handle registry.
///
/// Handle layout: `(generation_u16 << 16) | index_u16`.
/// Initial generation is `1` and wraps `65535 -> 1` so `GAME_NONE_ENTITY` (`0xFFFF_FFFF`) is
/// never produced (`index < WORLD_MAX_ENTITIES < 0xFFFF`).
pub struct EntityRegistry {
    generations: [u16; WORLD_MAX_ENTITIES],
    free_indices: [u16; WORLD_MAX_ENTITIES],
    free_len: usize,
    alive_words: [u64; ALIVE_BITSET_WORDS],
    body_pool_slot: [u16; WORLD_MAX_ENTITIES],
    free_body_slots: [u16; MAX_ENTITY_BODY_POOL],
    free_body_len: usize,
    body_cap: u32,
    live_count: u32,
    pub tags: [u32; WORLD_MAX_ENTITIES],
    pub flags: [u16; WORLD_MAX_ENTITIES],
}

impl EntityRegistry {
    /// Allocates and initializes an `EntityRegistry` directly on the heap via `alloc_zeroed`
    /// without staging ~650 KiB on 1 MiB Wasm/Windows stacks.
    pub fn boxed_with_pool(body_capacity: u32) -> Box<Self> {
        let layout = std::alloc::Layout::new::<Self>();
        // SAFETY: All fields contain valid zero-bit primitives; initialized cleanly in `reset_in_place`.
        let ptr = unsafe { std::alloc::alloc_zeroed(layout) as *mut Self };
        if ptr.is_null() {
            std::alloc::handle_alloc_error(layout);
        }
        // SAFETY: `ptr` belongs to the global allocator with `Layout::new::<Self>()`.
        let mut reg = unsafe { Box::from_raw(ptr) };
        reg.reset_in_place(body_capacity);
        reg
    }

    /// Resets all handles, generations, and the Tier-A body pool free stack with 0 allocations.
    pub fn reset_in_place(&mut self, body_capacity: u32) {
        self.generations.fill(1);
        self.alive_words.fill(0);
        self.body_pool_slot.fill(INVALID_BODY_SLOT);
        self.tags.fill(0);
        self.flags.fill(0);
        self.live_count = 0;

        // Push free entity indices in reverse so sequential allocations hand out `0, 1, 2, ...`.
        self.free_len = WORLD_MAX_ENTITIES;
        for (slot, dst) in self.free_indices.iter_mut().enumerate() {
            *dst = (WORLD_MAX_ENTITIES - 1 - slot) as u16;
        }

        let cap = (body_capacity as usize).min(MAX_ENTITY_BODY_POOL);
        self.body_cap = cap as u32;
        self.free_body_len = cap;
        for (slot, dst) in self.free_body_slots[..cap].iter_mut().enumerate() {
            *dst = (cap - 1 - slot) as u16;
        }
    }

    /// Reserves slots `[0..count)` immediately after reset so mode-managed entities
    /// (e.g. Horde crowd or Slice entities) occupy deterministic prefix indices without colliding
    /// with subsequent dynamic `sim_entity_alloc()` handles.
    pub fn reserve_prefix(&mut self, count: usize) {
        let n = count.min(WORLD_MAX_ENTITIES);
        for idx in 0..n {
            self.set_alive_bit(idx, true);
        }
        self.live_count = n as u32;
        self.free_len = WORLD_MAX_ENTITIES - n;
        for i in 0..self.free_len {
            self.free_indices[i] = (WORLD_MAX_ENTITIES - 1 - i) as u16;
        }
    }

    #[inline(always)]
    fn is_alive_bit(&self, idx: usize) -> bool {
        let w = idx >> 6;
        let b = idx & 63;
        ((self.alive_words[w] >> b) & 1) != 0
    }

    #[inline(always)]
    fn set_alive_bit(&mut self, idx: usize, alive: bool) {
        let w = idx >> 6;
        let b = idx & 63;
        if alive {
            self.alive_words[w] |= 1u64 << b;
        } else {
            self.alive_words[w] &= !(1u64 << b);
        }
    }

    #[inline(always)]
    pub const fn live_count(&self) -> u32 {
        self.live_count
    }

    #[inline(always)]
    pub const fn body_capacity(&self) -> u32 {
        self.body_cap
    }

    #[inline(always)]
    pub const fn free_body_slots_remaining(&self) -> usize {
        self.free_body_len
    }

    /// Allocates a fresh generational handle (`GAME_NONE_ENTITY` if `WORLD_MAX_ENTITIES` full).
    pub fn alloc(&mut self) -> u32 {
        if self.free_len == 0 {
            return GAME_NONE_ENTITY;
        }
        self.free_len -= 1;
        let idx = self.free_indices[self.free_len] as usize;
        self.set_alive_bit(idx, true);
        self.body_pool_slot[idx] = INVALID_BODY_SLOT;
        self.tags[idx] = 0;
        self.flags[idx] = 0;
        self.live_count = self.live_count.saturating_add(1);
        encode_entity_handle(idx as u16, self.generations[idx])
    }

    /// Returns `true` iff `handle` matches the current live generation at its index.
    #[inline]
    pub fn is_alive(&self, handle: u32) -> bool {
        if handle == GAME_NONE_ENTITY {
            return false;
        }
        let (idx_u16, gen) = decode_entity_handle(handle);
        let idx = idx_u16 as usize;
        idx < WORLD_MAX_ENTITIES && self.is_alive_bit(idx) && self.generations[idx] == gen
    }

    /// Resolves a generational `handle` to its AoSoA entity index iff still alive.
    #[inline]
    pub fn index_of_live(&self, handle: u32) -> Option<u32> {
        if handle == GAME_NONE_ENTITY {
            return None;
        }
        let (idx_u16, gen) = decode_entity_handle(handle);
        let idx = idx_u16 as usize;
        if idx < WORLD_MAX_ENTITIES && self.is_alive_bit(idx) && self.generations[idx] == gen {
            Some(idx as u32)
        } else {
            None
        }
    }

    /// Converts an AoSoA entity index back to its current live generational handle
    /// (or `GAME_NONE_ENTITY` if not currently live).
    #[inline]
    pub fn handle_at(&self, index: u32) -> u32 {
        if index == GAME_NONE_ENTITY {
            return GAME_NONE_ENTITY;
        }
        let idx = index as usize;
        if idx < WORLD_MAX_ENTITIES && self.is_alive_bit(idx) {
            encode_entity_handle(idx as u16, self.generations[idx])
        } else {
            GAME_NONE_ENTITY
        }
    }

    /// Allocates and binds a Tier-A physics pool slot to live entity index `entity_idx`.
    /// Returns `None` if the entity already owns a body slot or the pool is exhausted.
    #[inline]
    pub fn alloc_body_slot(&mut self, entity_idx: u32) -> Option<u32> {
        let idx = entity_idx as usize;
        if idx >= WORLD_MAX_ENTITIES
            || !self.is_alive_bit(idx)
            || self.body_pool_slot[idx] != INVALID_BODY_SLOT
            || self.free_body_len == 0
        {
            return None;
        }
        self.free_body_len -= 1;
        let slot = self.free_body_slots[self.free_body_len];
        self.body_pool_slot[idx] = slot;
        Some(slot as u32)
    }

    /// Returns a failed Tier-A body slot to the pool without freeing the entity handle itself.
    #[inline]
    pub fn rollback_body_slot(&mut self, entity_idx: u32) {
        let idx = entity_idx as usize;
        if idx >= WORLD_MAX_ENTITIES {
            return;
        }
        let slot = self.body_pool_slot[idx];
        if slot != INVALID_BODY_SLOT && self.free_body_len < MAX_ENTITY_BODY_POOL {
            self.free_body_slots[self.free_body_len] = slot;
            self.free_body_len += 1;
            self.body_pool_slot[idx] = INVALID_BODY_SLOT;
        }
    }

    /// Returns the bound Tier-A physics pool slot for `entity_idx`, if any.
    #[inline(always)]
    pub fn body_slot(&self, entity_idx: u32) -> Option<u32> {
        let idx = entity_idx as usize;
        if idx >= WORLD_MAX_ENTITIES {
            return None;
        }
        let slot = self.body_pool_slot[idx];
        if slot == INVALID_BODY_SLOT {
            None
        } else {
            Some(slot as u32)
        }
    }

    /// Despawns `handle`, deactivating any bound Tier-A rigid body, clearing AoSoA masks,
    /// freeing any `NavWorld` assignment (`on_entity_freed`), and bumping the slot generation.
    pub fn free<B: PhysicsBackend>(
        &mut self,
        handle: u32,
        aosoa: &mut AoSoAWorld,
        physics: &mut B,
        nav: Option<&mut NavWorld>,
    ) -> bool {
        self.free_with_ai(handle, aosoa, physics, nav, None)
    }

    /// Despawns `handle`, deactivating any bound Tier-A rigid body, clearing AoSoA masks,
    /// freeing `NavWorld`, `AiWorld`, and `TransformHierarchy` state (`on_entity_freed`),
    /// and bumping the generation.
    pub fn free_with_ai<B: PhysicsBackend>(
        &mut self,
        handle: u32,
        aosoa: &mut AoSoAWorld,
        physics: &mut B,
        nav: Option<&mut NavWorld>,
        ai: Option<&mut AiWorld>,
    ) -> bool {
        self.free_with_subsystems(handle, aosoa, physics, nav, ai, None)
    }

    /// Full despawn helper additionally detaching children/parent edges in `TransformHierarchy`.
    pub fn free_with_subsystems<B: PhysicsBackend>(
        &mut self,
        handle: u32,
        aosoa: &mut AoSoAWorld,
        physics: &mut B,
        nav: Option<&mut NavWorld>,
        ai: Option<&mut AiWorld>,
        hierarchy: Option<&mut TransformHierarchy>,
    ) -> bool {
        let Some(entity_idx) = self.index_of_live(handle) else {
            return false;
        };
        let idx = entity_idx as usize;

        self.set_alive_bit(idx, false);
        self.live_count = self.live_count.saturating_sub(1);

        let slot = self.body_pool_slot[idx];
        if slot != INVALID_BODY_SLOT {
            physics.deactivate_pooled_body(slot as u32);
            if self.free_body_len < MAX_ENTITY_BODY_POOL {
                self.free_body_slots[self.free_body_len] = slot;
                self.free_body_len += 1;
            }
            self.body_pool_slot[idx] = INVALID_BODY_SLOT;
        }

        aosoa.despawn_entity(entity_idx);
        if let Some(n) = nav {
            n.on_entity_freed(entity_idx);
        }
        if let Some(a) = ai {
            a.on_entity_freed(entity_idx);
        }
        if let Some(h) = hierarchy {
            h.on_entity_freed(entity_idx);
        }

        self.tags[idx] = 0;
        self.flags[idx] = 0;

        let next_gen = self.generations[idx].wrapping_add(1);
        self.generations[idx] = if next_gen == 0 { 1 } else { next_gen };

        if self.free_len < WORLD_MAX_ENTITIES {
            self.free_indices[self.free_len] = idx as u16;
            self.free_len += 1;
        }
        true
    }

    /// Writes `[px, py, pz, qx, qy, qz, qw]` for a live `handle` into `out` and returns `true`.
    #[inline]
    pub fn read_pose(&self, handle: u32, aosoa: &AoSoAWorld, out: &mut [f32; 7]) -> bool {
        let Some(entity_idx) = self.index_of_live(handle) else {
            return false;
        };
        let (pos, quat) = aosoa.entity_pose(entity_idx);
        out[0] = pos[0];
        out[1] = pos[1];
        out[2] = pos[2];
        out[3] = quat[0];
        out[4] = quat[1];
        out[5] = quat[2];
        out[6] = quat[3];
        true
    }

    /// Mixes active generational handles, body slots, tags, and flags into a deterministic hash.
    pub fn hash_state(&self, mix: &mut impl FnMut(u32)) {
        mix(self.live_count);
        mix(self.body_cap);
        for (w_idx, &w) in self.alive_words.iter().enumerate() {
            let mut bits = w;
            while bits != 0 {
                let tz = bits.trailing_zeros() as usize;
                bits &= bits - 1;
                let idx = (w_idx << 6) | tz;
                if idx < WORLD_MAX_ENTITIES {
                    mix(idx as u32);
                    mix(self.generations[idx] as u32);
                    mix(self.body_pool_slot[idx] as u32);
                    mix(self.tags[idx]);
                    mix(self.flags[idx] as u32);
                }
            }
        }
    }
}
