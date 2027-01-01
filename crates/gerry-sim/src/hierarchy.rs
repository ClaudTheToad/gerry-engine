//! Flat Topological Parent-Child Transform Hierarchy (`hierarchy.rs`).
//!
//! Heap-allocated on demand (`Option<Box<TransformHierarchy>>`, `0 B` `.bss`, `~570 KiB` heap)
//! when `GAME_OP_SET_PARENT` (`22`) or `WORLD_FLAG_HIERARCHY_ENABLED` (`1 << 7`) is active.
//! Propagates TRS transforms into `AoSoAWorld` in exact 16-bucket topological depth order inside
//! `FrameBumpArena` (`0` heap allocations per tick!).

use crate::aosoa::{AoSoAWorld, WORLD_MAX_ENTITIES};
use crate::arena::FrameBumpArena;
use core::mem::MaybeUninit;
use gerry_abi::{
    GAME_NONE_ENTITY, PARENT_FLAG_INHERIT_ROT, PARENT_FLAG_INHERIT_SCALE,
    PARENT_FLAG_KEEP_WORLD_POSE,
};
use glam::{Quat, Vec3};

/// Maximum nesting depth permitted in [`TransformHierarchy`] (`1..=16`).
pub const HIERARCHY_MAX_DEPTH: usize = 16;
/// Maximum simultaneous attached parent-child edges in [`TransformHierarchy`].
pub const HIERARCHY_MAX_CHILDREN: usize = 8_192;

const NONE_IDX: u16 = u16::MAX;
const NO_SLOT: u16 = u16::MAX;

/// Packed 44-byte parent-child edge record stored inside [`TransformHierarchy::slots`].
#[derive(Copy, Clone, Debug)]
pub struct HierarchySlot {
    pub local_pos: [f32; 3],
    pub local_scale: f32,
    pub local_rot: [f32; 4],
    pub child_idx: u16,
    pub parent_idx: u16,
    pub next_sibling: u16,
    pub prev_sibling: u16,
    pub flags: u16,
    pub depth: u8,
    pub active: u8,
}

impl Default for HierarchySlot {
    #[inline]
    fn default() -> Self {
        Self {
            local_pos: [0.0; 3],
            local_scale: 1.0,
            local_rot: [0.0, 0.0, 0.0, 1.0],
            child_idx: NONE_IDX,
            parent_idx: NONE_IDX,
            next_sibling: NO_SLOT,
            prev_sibling: NO_SLOT,
            flags: 0,
            depth: 0,
            active: 0,
        }
    }
}

/// On-demand heap-allocated flat topological transform hierarchy (`0 B` `.bss`).
pub struct TransformHierarchy {
    pub entity_to_slot: [u16; WORLD_MAX_ENTITIES],
    pub first_child_slot: [u16; WORLD_MAX_ENTITIES],
    pub slots: [HierarchySlot; HIERARCHY_MAX_CHILDREN],
    free_stack: [u16; HIERARCHY_MAX_CHILDREN],
    free_len: usize,
    high_water_slot: usize,
    pub active_count: u32,
    pub dirty: bool,
    pub cycle_rejects: u32,
    pub depth_overflow_drops: u32,
    pub capacity_drops: u32,
    pub orphan_cleanups: u32,
    pub max_depth_seen: u32,
    pub last_propagate_us_q8: u32,
}

#[inline]
fn sanitize_quat(q: [f32; 4]) -> [f32; 4] {
    let qv = Quat::from_array(q);
    if qv.is_finite() && qv.length_squared() > 1.0e-12 {
        qv.normalize().to_array()
    } else {
        [0.0, 0.0, 0.0, 1.0]
    }
}

#[inline]
fn sanitize_pos(p: [f32; 3]) -> [f32; 3] {
    [
        if p[0].is_finite() { p[0] } else { 0.0 },
        if p[1].is_finite() { p[1] } else { 0.0 },
        if p[2].is_finite() { p[2] } else { 0.0 },
    ]
}

#[inline]
fn sanitize_scale(s: f32) -> f32 {
    if s.is_finite() && s > 0.0 {
        s.max(1.0e-4)
    } else {
        1.0
    }
}

impl TransformHierarchy {
    /// Allocates and initializes a boxed [`TransformHierarchy`] directly on the heap via
    /// `alloc_zeroed` without staging `~570 KiB` on 1 MiB Wasm/Windows stacks.
    pub fn boxed_new() -> Box<Self> {
        let layout = std::alloc::Layout::new::<Self>();
        // SAFETY: All fields are plain integers, floats, and POD structs whose bits are
        // immediately overwritten by `reset_in_place()`.
        let ptr = unsafe { std::alloc::alloc_zeroed(layout) as *mut Self };
        if ptr.is_null() {
            std::alloc::handle_alloc_error(layout);
        }
        let mut h = unsafe { Box::from_raw(ptr) };
        h.reset_in_place();
        h
    }

    pub fn reset_in_place(&mut self) {
        self.entity_to_slot.fill(NO_SLOT);
        self.first_child_slot.fill(NO_SLOT);
        self.slots.fill(HierarchySlot::default());
        for (i, slot) in self
            .free_stack
            .iter_mut()
            .enumerate()
            .take(HIERARCHY_MAX_CHILDREN)
        {
            *slot = (HIERARCHY_MAX_CHILDREN - 1 - i) as u16;
        }
        self.free_len = HIERARCHY_MAX_CHILDREN;
        self.high_water_slot = 0;
        self.active_count = 0;
        self.dirty = false;
        self.cycle_rejects = 0;
        self.depth_overflow_drops = 0;
        self.capacity_drops = 0;
        self.orphan_cleanups = 0;
        self.max_depth_seen = 0;
        self.last_propagate_us_q8 = 0;
    }

    #[inline(always)]
    pub fn parent_of(&self, entity_idx: u32) -> Option<u32> {
        let idx = entity_idx as usize;
        if idx >= WORLD_MAX_ENTITIES {
            return None;
        }
        let slot = self.entity_to_slot[idx];
        if slot == NO_SLOT {
            return None;
        }
        let p = self.slots[slot as usize].parent_idx;
        if p == NONE_IDX {
            None
        } else {
            Some(p as u32)
        }
    }

    /// Returns `true` iff `entity_idx` is a direct or transitive descendant of `ancestor_idx`.
    #[inline]
    pub fn is_descendant_of(&self, entity_idx: u32, ancestor_idx: u32) -> bool {
        if entity_idx == ancestor_idx {
            return false;
        }
        let mut cur = entity_idx;
        for _ in 0..HIERARCHY_MAX_DEPTH {
            let Some(p) = self.parent_of(cur) else {
                return false;
            };
            if p == ancestor_idx {
                return true;
            }
            cur = p;
        }
        false
    }

    #[inline(always)]
    pub fn depth_of(&self, entity_idx: u32) -> u8 {
        let idx = entity_idx as usize;
        if idx >= WORLD_MAX_ENTITIES {
            return 0;
        }
        let slot = self.entity_to_slot[idx];
        if slot == NO_SLOT {
            0
        } else {
            self.slots[slot as usize].depth
        }
    }

    /// Reads the stored local TRS tuple `(pos, quat, scale)` if `entity_idx` is attached.
    #[inline]
    pub fn local_pose(&self, entity_idx: u32) -> Option<([f32; 3], [f32; 4], f32)> {
        let idx = entity_idx as usize;
        if idx >= WORLD_MAX_ENTITIES {
            return None;
        }
        let slot = self.entity_to_slot[idx];
        if slot == NO_SLOT {
            None
        } else {
            let s = &self.slots[slot as usize];
            Some((s.local_pos, s.local_rot, s.local_scale))
        }
    }

    /// Stackless O(subtree) scan computing maximum relative depth below `root_entity` and
    /// optionally updating every descendant's `depth` (`root_entity` has depth `root_depth`).
    fn walk_subtree_max_rel_or_set_depth(
        &mut self,
        root_entity: u16,
        set_depth: Option<u8>,
    ) -> usize {
        let mut cur = root_entity;
        let mut cur_rel = 0usize;
        let mut max_rel = 0usize;

        loop {
            let fc = self.first_child_slot[cur as usize];
            if fc != NO_SLOT {
                cur = self.slots[fc as usize].child_idx;
                cur_rel += 1;
                if cur_rel > max_rel {
                    max_rel = cur_rel;
                }
                if let Some(base_d) = set_depth {
                    self.slots[fc as usize].depth = (base_d as usize + cur_rel).min(255) as u8;
                }
                continue;
            }
            while cur != root_entity {
                let slot = self.entity_to_slot[cur as usize];
                if slot == NO_SLOT {
                    return max_rel;
                }
                let next_sib = self.slots[slot as usize].next_sibling;
                if next_sib != NO_SLOT {
                    cur = self.slots[next_sib as usize].child_idx;
                    if let Some(base_d) = set_depth {
                        self.slots[next_sib as usize].depth =
                            (base_d as usize + cur_rel).min(255) as u8;
                    }
                    break;
                }
                cur = self.slots[slot as usize].parent_idx;
                cur_rel -= 1;
            }
            if cur == root_entity && self.first_child_slot[cur as usize] == NO_SLOT {
                break;
            }
            if cur == root_entity {
                break;
            }
        }
        max_rel
    }

    fn unlink_slot_from_parent(&mut self, slot_idx: usize) {
        let s = self.slots[slot_idx];
        let p = s.parent_idx as usize;
        let prev = s.prev_sibling;
        let next = s.next_sibling;

        if prev != NO_SLOT {
            self.slots[prev as usize].next_sibling = next;
        } else if self.first_child_slot[p] == slot_idx as u16 {
            self.first_child_slot[p] = next;
        }
        if next != NO_SLOT {
            self.slots[next as usize].prev_sibling = prev;
        }
        self.slots[slot_idx].prev_sibling = NO_SLOT;
        self.slots[slot_idx].next_sibling = NO_SLOT;
    }

    fn link_slot_to_parent(&mut self, slot_idx: usize, parent_idx: u16) {
        let old_first = self.first_child_slot[parent_idx as usize];
        self.slots[slot_idx].parent_idx = parent_idx;
        self.slots[slot_idx].prev_sibling = NO_SLOT;
        self.slots[slot_idx].next_sibling = old_first;
        if old_first != NO_SLOT {
            self.slots[old_first as usize].prev_sibling = slot_idx as u16;
        }
        self.first_child_slot[parent_idx as usize] = slot_idx as u16;
    }

    /// Detaches `child_idx` from its current parent while keeping its own children intact at
    /// `child_idx` as a new root (`depth = 0`, descendants shifted accordingly).
    pub fn detach_child(&mut self, child_idx: u32) -> bool {
        let idx = child_idx as usize;
        if idx >= WORLD_MAX_ENTITIES {
            return false;
        }
        let slot = self.entity_to_slot[idx];
        if slot == NO_SLOT {
            return false;
        }
        let slot_idx = slot as usize;
        self.unlink_slot_from_parent(slot_idx);
        self.entity_to_slot[idx] = NO_SLOT;
        self.slots[slot_idx] = HierarchySlot::default();
        if self.free_len < HIERARCHY_MAX_CHILDREN {
            self.free_stack[self.free_len] = slot;
            self.free_len += 1;
        }
        self.active_count = self.active_count.saturating_sub(1);
        let _ = self.walk_subtree_max_rel_or_set_depth(idx as u16, Some(0));
        self.dirty = true;
        true
    }

    /// Attaches `child_idx` under `parent_idx` (or detaches when `parent_idx == GAME_NONE_ENTITY`),
    /// enforcing a `<= 16`-step ancestor cycle guard and `HIERARCHY_MAX_DEPTH = 16`.
    pub fn set_parent(
        &mut self,
        child_idx: u32,
        parent_idx: u32,
        flags: u16,
        aosoa: &AoSoAWorld,
    ) -> bool {
        let c_usize = child_idx as usize;
        if c_usize >= WORLD_MAX_ENTITIES {
            return false;
        }
        if parent_idx == GAME_NONE_ENTITY {
            return self.detach_child(child_idx);
        }
        let p_usize = parent_idx as usize;
        if p_usize >= WORLD_MAX_ENTITIES {
            return false;
        }
        if child_idx == parent_idx {
            self.cycle_rejects = self.cycle_rejects.saturating_add(1);
            return false;
        }

        // Cycle + max depth guard walking parent ancestors <= HIERARCHY_MAX_DEPTH steps.
        let mut cur = p_usize as u16;
        let mut parent_depth = 0usize;
        while self.entity_to_slot[cur as usize] != NO_SLOT {
            let slot = self.entity_to_slot[cur as usize] as usize;
            let anc = self.slots[slot].parent_idx;
            if anc == c_usize as u16 {
                self.cycle_rejects = self.cycle_rejects.saturating_add(1);
                return false;
            }
            parent_depth += 1;
            if anc == NONE_IDX {
                break;
            }
            if parent_depth >= HIERARCHY_MAX_DEPTH {
                self.depth_overflow_drops = self.depth_overflow_drops.saturating_add(1);
                return false;
            }
            cur = anc;
        }
        if parent_depth >= HIERARCHY_MAX_DEPTH {
            self.depth_overflow_drops = self.depth_overflow_drops.saturating_add(1);
            return false;
        }

        let child_subtree_rel = self.walk_subtree_max_rel_or_set_depth(c_usize as u16, None);
        let new_child_depth = parent_depth + 1;
        if new_child_depth + child_subtree_rel > HIERARCHY_MAX_DEPTH {
            self.depth_overflow_drops = self.depth_overflow_drops.saturating_add(1);
            return false;
        }

        // Compute new local TRS BEFORE relinking.
        let (local_pos, local_rot, local_scale) = if (flags & PARENT_FLAG_KEEP_WORLD_POSE) != 0 {
            let (p_pos, p_rot, p_scale) = aosoa.entity_pose_scale(parent_idx);
            let (c_pos, c_rot, c_scale) = aosoa.entity_pose_scale(child_idx);
            let eff_ps = if (flags & PARENT_FLAG_INHERIT_SCALE) != 0 && p_scale.abs() > 1.0e-6 {
                p_scale
            } else {
                1.0
            };
            let inv_ps = 1.0 / eff_ps;
            let delta = (Vec3::from_array(c_pos) - Vec3::from_array(p_pos)) * inv_ps;
            if (flags & PARENT_FLAG_INHERIT_ROT) != 0 {
                let pq = Quat::from_array(sanitize_quat(p_rot)).normalize();
                let inv_pr = pq.conjugate();
                let cq = Quat::from_array(sanitize_quat(c_rot)).normalize();
                (
                    sanitize_pos((inv_pr * delta).to_array()),
                    sanitize_quat((inv_pr * cq).to_array()),
                    sanitize_scale(c_scale * inv_ps),
                )
            } else {
                (
                    sanitize_pos(delta.to_array()),
                    sanitize_quat(c_rot),
                    sanitize_scale(c_scale * inv_ps),
                )
            }
        } else if self.entity_to_slot[c_usize] != NO_SLOT {
            let s = &self.slots[self.entity_to_slot[c_usize] as usize];
            (s.local_pos, s.local_rot, s.local_scale)
        } else {
            let (c_pos, c_rot, c_scale) = aosoa.entity_pose_scale(child_idx);
            (
                sanitize_pos(c_pos),
                sanitize_quat(c_rot),
                sanitize_scale(c_scale),
            )
        };

        let slot = if self.entity_to_slot[c_usize] != NO_SLOT {
            let existing = self.entity_to_slot[c_usize];
            self.unlink_slot_from_parent(existing as usize);
            existing
        } else {
            if self.free_len == 0 {
                self.capacity_drops = self.capacity_drops.saturating_add(1);
                return false;
            }
            self.free_len -= 1;
            let fresh = self.free_stack[self.free_len];
            let su = fresh as usize;
            if su + 1 > self.high_water_slot {
                self.high_water_slot = su + 1;
            }
            self.entity_to_slot[c_usize] = fresh;
            self.active_count += 1;
            fresh
        };

        let su = slot as usize;
        self.slots[su].local_pos = local_pos;
        self.slots[su].local_rot = local_rot;
        self.slots[su].local_scale = local_scale;
        self.slots[su].child_idx = c_usize as u16;
        self.slots[su].flags = flags;
        self.slots[su].depth = new_child_depth as u8;
        self.slots[su].active = 1;
        self.link_slot_to_parent(su, p_usize as u16);

        if child_subtree_rel > 0 {
            let _ =
                self.walk_subtree_max_rel_or_set_depth(c_usize as u16, Some(new_child_depth as u8));
        }
        self.dirty = true;
        true
    }

    /// Updates `child_idx`'s local TRS pose in O(1).
    pub fn set_local_pose(
        &mut self,
        child_idx: u32,
        pos: [f32; 3],
        rot: [f32; 4],
        scale: f32,
    ) -> bool {
        let idx = child_idx as usize;
        if idx >= WORLD_MAX_ENTITIES {
            return false;
        }
        let slot = self.entity_to_slot[idx];
        if slot == NO_SLOT {
            return false;
        }
        let s = &mut self.slots[slot as usize];
        s.local_pos = sanitize_pos(pos);
        s.local_rot = sanitize_quat(rot);
        s.local_scale = sanitize_scale(scale);
        self.dirty = true;
        true
    }

    /// Detaches `entity_idx` from any parent AND detaches all direct children of `entity_idx`
    /// when `entity_idx` is freed (`EntityRegistry::free`).
    pub fn on_entity_freed(&mut self, entity_idx: u32) {
        let idx = entity_idx as usize;
        if idx >= WORLD_MAX_ENTITIES {
            return;
        }
        let _ = self.detach_child(entity_idx);
        while self.first_child_slot[idx] != NO_SLOT {
            let child_slot = self.first_child_slot[idx] as usize;
            let child_e = self.slots[child_slot].child_idx as u32;
            if self.detach_child(child_e) {
                self.orphan_cleanups = self.orphan_cleanups.saturating_add(1);
            }
        }
    }

    #[inline(always)]
    fn propagate_single_slot(slot_data: HierarchySlot, aosoa: &mut AoSoAWorld, snap_prev: bool) {
        let parent_eid = slot_data.parent_idx as u32;
        let child_eid = slot_data.child_idx as u32;
        let (p_pos, p_rot, p_scale) = aosoa.entity_pose_scale(parent_eid);

        let eff_ps = if (slot_data.flags & PARENT_FLAG_INHERIT_SCALE) != 0 {
            p_scale
        } else {
            1.0
        };
        let scaled_local = Vec3::from_array(slot_data.local_pos) * eff_ps;
        let (w_pos, w_rot) = if (slot_data.flags & PARENT_FLAG_INHERIT_ROT) != 0 {
            let pq = Quat::from_array(p_rot).normalize();
            let lq = Quat::from_array(slot_data.local_rot);
            (
                (Vec3::from_array(p_pos) + pq * scaled_local).to_array(),
                (pq * lq).normalize().to_array(),
            )
        } else {
            (
                (Vec3::from_array(p_pos) + scaled_local).to_array(),
                slot_data.local_rot,
            )
        };
        let w_scale = (eff_ps * slot_data.local_scale).max(1.0e-4);
        aosoa.write_hierarchy_pose(child_eid, w_pos, w_rot, w_scale, snap_prev);
    }

    /// Topologically sorts active parent-child edges by depth `1..=16` via a 16-bucket counting
    /// sort inside `arena` (`0` heap allocations) and writes propagated world poses into `aosoa`.
    pub fn propagate(
        &mut self,
        aosoa: &mut AoSoAWorld,
        arena: &mut FrameBumpArena,
        snap_prev: bool,
    ) {
        self.dirty = false;
        let n = self.active_count as usize;
        if n == 0 {
            self.max_depth_seen = 0;
            self.last_propagate_us_q8 = 0;
            return;
        }
        #[cfg(not(target_arch = "wasm32"))]
        let t0 = std::time::Instant::now();

        let scan_end = self.high_water_slot.min(HIERARCHY_MAX_CHILDREN);
        let mark = arena.mark();

        if let Some(sorted_uninit) = arena.alloc_uninit_slice::<u16>(n) {
            let mut counts = [0u32; HIERARCHY_MAX_DEPTH];
            let mut max_d = 0u32;
            for node in self.slots.iter().take(scan_end) {
                if node.active != 0
                    && node.depth >= 1
                    && (node.depth as usize) <= HIERARCHY_MAX_DEPTH
                {
                    counts[(node.depth as usize) - 1] += 1;
                    max_d = max_d.max(node.depth as u32);
                }
            }
            self.max_depth_seen = max_d;
            let mut offsets = [0usize; HIERARCHY_MAX_DEPTH];
            let mut total = 0usize;
            for d in 0..HIERARCHY_MAX_DEPTH {
                offsets[d] = total;
                total += counts[d] as usize;
            }
            let mut cursors = offsets;
            for (s, node) in self.slots.iter().enumerate().take(scan_end) {
                if node.active != 0
                    && node.depth >= 1
                    && (node.depth as usize) <= HIERARCHY_MAX_DEPTH
                {
                    let b = (node.depth as usize) - 1;
                    let dst = cursors[b];
                    if dst < n {
                        sorted_uninit[dst] = MaybeUninit::new(s as u16);
                        cursors[b] = dst + 1;
                    }
                }
            }
            // SAFETY: `total <= n` slots in `0..total` were initialized above.
            let sorted = unsafe {
                core::slice::from_raw_parts(sorted_uninit.as_ptr() as *const u16, total.min(n))
            };
            for &slot_u16 in sorted {
                let node = self.slots[slot_u16 as usize];
                Self::propagate_single_slot(node, aosoa, snap_prev);
            }
            arena.rewind(mark);
        } else {
            arena.rewind(mark);
            let mut max_d = 0u32;
            for d in 1..=(HIERARCHY_MAX_DEPTH as u8) {
                for node in self.slots.iter().take(scan_end) {
                    if node.active != 0 && node.depth == d {
                        max_d = max_d.max(d as u32);
                        Self::propagate_single_slot(*node, aosoa, snap_prev);
                    }
                }
            }
            self.max_depth_seen = max_d;
        }
        #[cfg(not(target_arch = "wasm32"))]
        {
            let ns = t0.elapsed().as_nanos();
            self.last_propagate_us_q8 = ((ns * 256) / 1000).min(u32::MAX as u128) as u32;
        }
        #[cfg(target_arch = "wasm32")]
        {
            self.last_propagate_us_q8 = self.active_count.saturating_mul(16);
        }
    }

    /// Populates `out` (`FEATURE_HIERARCHY`, `#[repr(C)] HierarchyInfo`) with safe telemetry.
    pub fn fill_info(&self, out: &mut gerry_abi::HierarchyInfo) {
        out.magic = gerry_abi::HIERARCHY_INFO_MAGIC;
        out.version = gerry_abi::HIERARCHY_ABI_VERSION;
        out.flags = 1;
        out.max_entities = WORLD_MAX_ENTITIES as u32;
        out.attached_count = self.active_count;
        out.max_depth = self.max_depth_seen;
        out.cycle_rejects = self.cycle_rejects;
        out.orphan_cleanups = self.orphan_cleanups;
        out.last_propagate_us_q8 = self.last_propagate_us_q8;
        out._reserved = [0; 7];
    }

    /// Deterministic FNV-1a 64-bit hash covering all attached parent-child relationships & poses.
    pub fn compute_state_hash(&self) -> u64 {
        let mut h = 0xCBF2_9CE4_8422_2325u64;
        #[inline(always)]
        fn mix_u32(h: &mut u64, v: u32) {
            *h ^= v as u64;
            *h = h.wrapping_mul(0x0100_0000_01B3);
        }
        mix_u32(&mut h, self.active_count);
        mix_u32(&mut h, self.cycle_rejects);
        mix_u32(&mut h, self.depth_overflow_drops);
        if self.active_count == 0 {
            return h;
        }
        let scan_end = self.high_water_slot.min(HIERARCHY_MAX_CHILDREN);
        for node in self.slots.iter().take(scan_end) {
            if node.active == 0 {
                continue;
            }
            mix_u32(&mut h, node.child_idx as u32);
            mix_u32(&mut h, node.parent_idx as u32);
            mix_u32(&mut h, ((node.flags as u32) << 8) | (node.depth as u32));
            mix_u32(&mut h, node.local_pos[0].to_bits());
            mix_u32(&mut h, node.local_pos[1].to_bits());
            mix_u32(&mut h, node.local_pos[2].to_bits());
            mix_u32(&mut h, node.local_rot[0].to_bits());
            mix_u32(&mut h, node.local_rot[1].to_bits());
            mix_u32(&mut h, node.local_rot[2].to_bits());
            mix_u32(&mut h, node.local_rot[3].to_bits());
            mix_u32(&mut h, node.local_scale.to_bits());
        }
        h
    }
}
