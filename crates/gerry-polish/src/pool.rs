//! `#![no_std]` `#![forbid(unsafe_code)]` Generational Pools, Ping-Pong Frame Arena &
//! `THREE.BatchedMesh` Guard Math (`pool.rs`).
//!
//! Zero heap allocations, zero panics/unwraps, and `core`-only data structures.

use core::num::NonZeroU32;

const FREE_NONE: u32 = u32::MAX;

/// Generational 32-bit opaque handle packing a 20-bit slot index (`0..1_048_576`) and a
/// 12-bit non-zero generation (`1..=4095`).
///
/// Wrapped over [`NonZeroU32`] with `#[repr(transparent)]`, guaranteeing `Option<PolishHandle>`
/// is strictly 4 bytes via Rust niche-value optimization.
#[repr(transparent)]
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct PolishHandle(NonZeroU32);

const _: () = assert!(core::mem::size_of::<PolishHandle>() == 4);
const _: () = assert!(core::mem::size_of::<Option<PolishHandle>>() == 4);

impl PolishHandle {
    /// Number of low bits encoding the slot index.
    pub const INDEX_BITS: u32 = 20;
    /// Number of high bits encoding the non-zero generation.
    pub const GEN_BITS: u32 = 12;
    /// Maximum addressable slot capacity (`1 << 20 = 1_048_576`).
    pub const MAX_INDEX: usize = 1usize << Self::INDEX_BITS;
    /// Bitmask for extracting the 20-bit slot index.
    pub const INDEX_MASK: u32 = (1u32 << Self::INDEX_BITS) - 1;
    /// Maximum 12-bit generation value (`4095`).
    pub const GEN_MASK: u16 = ((1u32 << Self::GEN_BITS) - 1) as u16;

    /// Constructs a [`PolishHandle`] if `index < MAX_INDEX` and `generation` is in `1..=GEN_MASK`.
    #[inline]
    pub const fn new(index: u32, generation: u16) -> Option<Self> {
        if index > Self::INDEX_MASK || generation == 0 || generation > Self::GEN_MASK {
            return None;
        }
        let raw = ((generation as u32) << Self::INDEX_BITS) | index;
        match NonZeroU32::new(raw) {
            Some(nz) => Some(Self(nz)),
            None => None,
        }
    }

    /// Reconstructs a [`PolishHandle`] from a raw packed `u32`, rejecting zero generation.
    #[inline]
    pub const fn from_raw(raw: u32) -> Option<Self> {
        if (raw >> Self::INDEX_BITS) == 0 {
            return None;
        }
        match NonZeroU32::new(raw) {
            Some(nz) => Some(Self(nz)),
            None => None,
        }
    }

    /// Extracts the 20-bit slot index as `usize`.
    #[inline]
    pub const fn index(self) -> usize {
        (self.0.get() & Self::INDEX_MASK) as usize
    }

    /// Extracts the 20-bit slot index as `u32`.
    #[inline]
    pub const fn index_u32(self) -> u32 {
        self.0.get() & Self::INDEX_MASK
    }

    /// Extracts the 12-bit non-zero generation (`1..=4095`).
    #[inline]
    pub const fn generation(self) -> u16 {
        (self.0.get() >> Self::INDEX_BITS) as u16
    }

    /// Returns the packed 32-bit representation.
    #[inline]
    pub const fn to_raw(self) -> u32 {
        self.0.get()
    }
}

#[inline]
const fn next_generation(gen_val: u16) -> u16 {
    let wrapped = gen_val.wrapping_add(1) & PolishHandle::GEN_MASK;
    if wrapped == 0 {
        1
    } else {
        wrapped
    }
}

#[derive(Clone, Copy, Debug)]
struct SparseSlot {
    dense_or_next: u32,
    generation: u16,
    occupied: bool,
}

impl SparseSlot {
    const EMPTY: Self = Self {
        dense_or_next: FREE_NONE,
        generation: 1,
        occupied: false,
    };
}

/// Fixed-capacity `O(1)` generational slot map with dense `O(len)` iteration and zero allocation.
///
/// Rejects stale/ABA handles via 12-bit non-zero generations (`1..=4095`, wrapping past `0`).
pub struct HandlePool<T, const N: usize> {
    sparse: [SparseSlot; N],
    dense_values: [Option<T>; N],
    dense_handles: [Option<PolishHandle>; N],
    dense_sparse_idx: [u32; N],
    free_head: u32,
    virgin_head: usize,
    len: usize,
}

impl<T, const N: usize> HandlePool<T, N> {
    const NONE_VAL: Option<T> = None;
    const NONE_HANDLE: Option<PolishHandle> = None;

    /// Creates an empty pool with `O(1)` initialization and zero heap allocations.
    #[inline]
    pub const fn new() -> Self {
        Self {
            sparse: [SparseSlot::EMPTY; N],
            dense_values: [Self::NONE_VAL; N],
            dense_handles: [Self::NONE_HANDLE; N],
            dense_sparse_idx: [0; N],
            free_head: FREE_NONE,
            virgin_head: 0,
            len: 0,
        }
    }

    /// Maximum number of simultaneously live entries (`min(N, 2^20)`).
    #[inline]
    pub const fn capacity(&self) -> usize {
        if N <= PolishHandle::MAX_INDEX {
            N
        } else {
            PolishHandle::MAX_INDEX
        }
    }

    /// Number of currently live entries.
    #[inline]
    pub const fn len(&self) -> usize {
        self.len
    }

    /// Returns `true` when no entries are currently live.
    #[inline]
    pub const fn is_empty(&self) -> bool {
        self.len == 0
    }

    /// Inserts `value` into a free slot in `O(1)` time, returning its generational handle or `Err(value)` if full.
    pub fn alloc(&mut self, value: T) -> Result<PolishHandle, T> {
        let cap = self.capacity();
        if self.len >= cap {
            return Err(value);
        }

        let (sparse_idx, generation, was_free_list) = if self.free_head != FREE_NONE {
            let idx = self.free_head as usize;
            let Some(slot) = self.sparse.get_mut(idx) else {
                return Err(value);
            };
            let gen_val = if slot.generation == 0 || slot.generation > PolishHandle::GEN_MASK {
                1
            } else {
                slot.generation
            };
            self.free_head = slot.dense_or_next;
            (idx, gen_val, true)
        } else if self.virgin_head < cap {
            let idx = self.virgin_head;
            self.virgin_head += 1;
            (idx, 1, false)
        } else {
            return Err(value);
        };

        let Some(handle) = PolishHandle::new(sparse_idx as u32, generation) else {
            if was_free_list {
                if let Some(slot) = self.sparse.get_mut(sparse_idx) {
                    slot.dense_or_next = self.free_head;
                    self.free_head = sparse_idx as u32;
                }
            }
            return Err(value);
        };

        let dense_idx = self.len;
        let Some(dense_val_slot) = self.dense_values.get_mut(dense_idx) else {
            return Err(value);
        };
        let Some(dense_handle_slot) = self.dense_handles.get_mut(dense_idx) else {
            return Err(value);
        };
        let Some(dense_sparse_slot) = self.dense_sparse_idx.get_mut(dense_idx) else {
            return Err(value);
        };
        let Some(sparse_slot) = self.sparse.get_mut(sparse_idx) else {
            return Err(value);
        };

        *dense_val_slot = Some(value);
        *dense_handle_slot = Some(handle);
        *dense_sparse_slot = sparse_idx as u32;
        sparse_slot.occupied = true;
        sparse_slot.generation = generation;
        sparse_slot.dense_or_next = dense_idx as u32;
        self.len = dense_idx + 1;

        Ok(handle)
    }

    /// Alias for [`Self::alloc`].
    #[inline]
    pub fn insert(&mut self, value: T) -> Result<PolishHandle, T> {
        self.alloc(value)
    }

    /// Frees `handle` in `O(1)` time, bumping its slot generation (skipping `0`) and returning the removed value.
    pub fn free(&mut self, handle: PolishHandle) -> Option<T> {
        let sparse_idx = handle.index();
        let (dense_idx, cur_gen) = {
            let slot = self.sparse.get(sparse_idx)?;
            if !slot.occupied || slot.generation != handle.generation() {
                return None;
            }
            (slot.dense_or_next as usize, slot.generation)
        };

        let last_idx = self.len.checked_sub(1)?;
        if dense_idx > last_idx {
            return None;
        }

        let removed = self.dense_values.get_mut(dense_idx)?.take()?;
        if let Some(h) = self.dense_handles.get_mut(dense_idx) {
            *h = None;
        }

        if dense_idx != last_idx {
            let moved_val = self.dense_values.get_mut(last_idx).and_then(Option::take);
            let moved_handle = self.dense_handles.get_mut(last_idx).and_then(Option::take);
            let moved_sparse = self.dense_sparse_idx.get(last_idx).copied();

            if let (Some(val), Some(h), Some(ms_idx)) = (moved_val, moved_handle, moved_sparse) {
                if let Some(dst_v) = self.dense_values.get_mut(dense_idx) {
                    *dst_v = Some(val);
                }
                if let Some(dst_h) = self.dense_handles.get_mut(dense_idx) {
                    *dst_h = Some(h);
                }
                if let Some(dst_s) = self.dense_sparse_idx.get_mut(dense_idx) {
                    *dst_s = ms_idx;
                }
                if let Some(ms_slot) = self.sparse.get_mut(ms_idx as usize) {
                    ms_slot.dense_or_next = dense_idx as u32;
                }
            }
        }

        self.len = last_idx;
        if let Some(slot) = self.sparse.get_mut(sparse_idx) {
            slot.occupied = false;
            slot.generation = next_generation(cur_gen);
            slot.dense_or_next = self.free_head;
            self.free_head = sparse_idx as u32;
        }

        Some(removed)
    }

    /// Alias for [`Self::free`].
    #[inline]
    pub fn remove(&mut self, handle: PolishHandle) -> Option<T> {
        self.free(handle)
    }

    /// Returns `true` if `handle` currently points to a live slot.
    #[inline]
    pub fn contains(&self, handle: PolishHandle) -> bool {
        self.get(handle).is_some()
    }

    /// Returns a shared reference to the live entry for `handle`, or `None` if stale/invalid.
    #[inline]
    pub fn get(&self, handle: PolishHandle) -> Option<&T> {
        let slot = self.sparse.get(handle.index())?;
        if !slot.occupied || slot.generation != handle.generation() {
            return None;
        }
        let dense_idx = slot.dense_or_next as usize;
        if dense_idx >= self.len {
            return None;
        }
        self.dense_values.get(dense_idx).and_then(Option::as_ref)
    }

    /// Returns a mutable reference to the live entry for `handle`, or `None` if stale/invalid.
    #[inline]
    pub fn get_mut(&mut self, handle: PolishHandle) -> Option<&mut T> {
        let slot = self.sparse.get(handle.index())?;
        if !slot.occupied || slot.generation != handle.generation() {
            return None;
        }
        let dense_idx = slot.dense_or_next as usize;
        if dense_idx >= self.len {
            return None;
        }
        self.dense_values
            .get_mut(dense_idx)
            .and_then(Option::as_mut)
    }

    /// Iterates over all live `(PolishHandle, &T)` pairs in dense `O(len)` order.
    #[inline]
    pub fn iter(&self) -> impl Iterator<Item = (PolishHandle, &T)> {
        let len = self.len;
        let handles = self.dense_handles.get(..len).unwrap_or(&[]);
        let values = self.dense_values.get(..len).unwrap_or(&[]);
        handles
            .iter()
            .zip(values.iter())
            .filter_map(|(h, v)| Some(((*h)?, v.as_ref()?)))
    }

    /// Iterates over all live `(PolishHandle, &mut T)` pairs in dense `O(len)` order.
    #[inline]
    pub fn iter_mut(&mut self) -> impl Iterator<Item = (PolishHandle, &mut T)> {
        let len = self.len;
        let handles = self.dense_handles.get(..len).unwrap_or(&[]);
        let values = self.dense_values.get_mut(..len).unwrap_or(&mut []);
        handles
            .iter()
            .zip(values.iter_mut())
            .filter_map(|(h, v)| Some(((*h)?, v.as_mut()?)))
    }

    /// Clears all live entries while advancing their slot generations to invalidate old handles.
    pub fn clear(&mut self) {
        let len = self.len;
        if let Some(active_sparse) = self.dense_sparse_idx.get(..len) {
            for &s_idx in active_sparse {
                if let Some(slot) = self.sparse.get_mut(s_idx as usize) {
                    slot.occupied = false;
                    slot.generation = next_generation(slot.generation);
                    slot.dense_or_next = self.free_head;
                    self.free_head = s_idx;
                }
            }
        }
        if let Some(vals) = self.dense_values.get_mut(..len) {
            for v in vals {
                *v = None;
            }
        }
        if let Some(hs) = self.dense_handles.get_mut(..len) {
            for h in hs {
                *h = None;
            }
        }
        self.len = 0;
    }
}

impl<T, const N: usize> Default for HandlePool<T, N> {
    #[inline]
    fn default() -> Self {
        Self::new()
    }
}

#[repr(C, align(64))]
#[derive(Clone, Copy)]
struct AlignedBuffer<const BYTES: usize> {
    bytes: [u8; BYTES],
}

impl<const BYTES: usize> AlignedBuffer<BYTES> {
    const ZEROED: Self = Self { bytes: [0; BYTES] };
}

/// Ping-pong double-buffered linear scratch arena (`O(1)` reset, zero heap allocation, zero panic).
///
/// One buffer serves the current frame's allocations while the alternate buffer retains the
/// previous frame's data until [`Self::swap_and_reset`] flips active buffers.
pub struct DoubleBufferedArena<const BYTES: usize> {
    bufs: [AlignedBuffer<BYTES>; 2],
    cursors: [usize; 2],
    active: usize,
}

impl<const BYTES: usize> DoubleBufferedArena<BYTES> {
    /// Creates a zero-initialized ping-pong arena of `2 * BYTES` bytes.
    #[inline]
    pub const fn new() -> Self {
        Self {
            bufs: [AlignedBuffer::ZEROED; 2],
            cursors: [0, 0],
            active: 0,
        }
    }

    /// Capacity in bytes of each individual ping-pong buffer.
    #[inline]
    pub const fn capacity(&self) -> usize {
        BYTES
    }

    /// Index (`0` or `1`) of the currently active write buffer.
    #[inline]
    pub const fn active_index(&self) -> usize {
        self.active
    }

    /// Bytes currently consumed in the active write buffer.
    #[inline]
    pub fn active_used(&self) -> usize {
        self.cursors.get(self.active).copied().unwrap_or(0)
    }

    /// Remaining bytes available in the active write buffer.
    #[inline]
    pub fn active_remaining(&self) -> usize {
        BYTES.saturating_sub(self.active_used())
    }

    /// Switches to the alternate buffer (`active ^= 1`) and resets its bump cursor to `0` in `O(1)`.
    #[inline]
    pub fn swap_and_reset(&mut self) {
        self.active ^= 1;
        if let Some(c) = self.cursors.get_mut(self.active) {
            *c = 0;
        }
    }

    /// Resets both ping-pong buffers to offset `0`.
    #[inline]
    pub fn reset_all(&mut self) {
        self.cursors = [0, 0];
        self.active = 0;
    }

    /// Allocates `size` bytes aligned to `align` (must be a power of two) from the active buffer.
    ///
    /// Returns `None` without mutating the cursor if `align` is not a power of two or capacity is
    /// exhausted. Zero panics.
    pub fn alloc_bytes(&mut self, size: usize, align: usize) -> Option<&mut [u8]> {
        if !align.is_power_of_two() {
            return None;
        }
        let active_idx = self.active & 1;
        let cursor = self.cursors.get(active_idx).copied()?;
        let buf = self.bufs.get_mut(active_idx)?;
        let base_addr = buf.bytes.as_ptr() as usize;
        let cur_addr = base_addr.checked_add(cursor)?;
        let align_mask = align - 1;
        let aligned_addr = cur_addr.checked_add(align_mask)? & !align_mask;
        let start = aligned_addr.checked_sub(base_addr)?;
        let end = start.checked_add(size)?;
        if end > BYTES {
            return None;
        }
        let slice = buf.bytes.get_mut(start..end)?;
        if let Some(c) = self.cursors.get_mut(active_idx) {
            *c = end;
        }
        Some(slice)
    }

    /// Allocates `size` zero-filled bytes aligned to `align` from the active buffer.
    pub fn alloc_zeroed_bytes(&mut self, size: usize, align: usize) -> Option<&mut [u8]> {
        let slice = self.alloc_bytes(size, align)?;
        slice.fill(0);
        Some(slice)
    }

    /// Returns a read-only view over bytes written in the currently active buffer.
    #[inline]
    pub fn active_slice(&self) -> &[u8] {
        let idx = self.active & 1;
        let end = self.cursors.get(idx).copied().unwrap_or(0).min(BYTES);
        self.bufs
            .get(idx)
            .and_then(|b| b.bytes.get(..end))
            .unwrap_or(&[])
    }

    /// Returns a read-only view over bytes written in the previous frame's buffer.
    #[inline]
    pub fn previous_slice(&self) -> &[u8] {
        let idx = (self.active ^ 1) & 1;
        let end = self.cursors.get(idx).copied().unwrap_or(0).min(BYTES);
        self.bufs
            .get(idx)
            .and_then(|b| b.bytes.get(..end))
            .unwrap_or(&[])
    }
}

impl<const BYTES: usize> Default for DoubleBufferedArena<BYTES> {
    #[inline]
    fn default() -> Self {
        Self::new()
    }
}

/// Pure math guard for Three.js r188 `THREE.BatchedMesh` capacity reservation, fragmentation
/// compaction scheduling, and non-negative instance scale sanitization.
pub struct BatchedMeshGuard;

impl BatchedMeshGuard {
    /// Minimum safe instance scale accepted by `BatchedMesh.setMatrixAt` (`1e-4`).
    pub const MIN_INSTANCE_SCALE: f32 = 1.0e-4;
    /// Fallback scale cap used when input scale is `+inf`.
    pub const MAX_INF_FALLBACK_SCALE: f32 = 1.0e6;
    /// Minimum dead-vertex ratio (`35%`) before scheduling `BatchedMesh.optimize()`.
    pub const FRAGMENTATION_THRESHOLD_PCT: u64 = 35;
    /// Minimum frame idle headroom (`6,000 us` = `6.0 ms`) required to optimize during gameplay.
    pub const MIN_OPTIMIZE_HEADROOM_US: u32 = 6_000;

    /// Computes `(reserved_verts, reserved_indices)` as `ceil(max(lod0..2) * 1.10)` using exact
    /// deterministic integer arithmetic so `BatchedMesh.setGeometryAt` can swap LODs in-place.
    #[inline]
    pub const fn compute_reserved_counts(
        lod_vert_counts: [u32; 3],
        lod_idx_counts: [u32; 3],
    ) -> (u32, u32) {
        let max_v = max3_u32(lod_vert_counts[0], lod_vert_counts[1], lod_vert_counts[2]);
        let max_i = max3_u32(lod_idx_counts[0], lod_idx_counts[1], lod_idx_counts[2]);
        (reserve_plus_10_pct(max_v), reserve_plus_10_pct(max_i))
    }

    /// Returns `true` when vertex buffer fragmentation exceeds `35%` (`dead_verts / reserved_verts > 0.35`)
    /// AND frame headroom exceeds `6,000 us`.
    #[inline]
    pub const fn should_optimize(
        dead_verts: u32,
        reserved_verts: u32,
        frame_headroom_us: u32,
    ) -> bool {
        Self::should_optimize_with_curtain(dead_verts, reserved_verts, frame_headroom_us, false)
    }

    /// Returns `true` when fragmentation exceeds `35%` AND either `behind_curtain` is `true` or
    /// `frame_headroom_us > 6_000`.
    #[inline]
    pub const fn should_optimize_with_curtain(
        dead_verts: u32,
        reserved_verts: u32,
        frame_headroom_us: u32,
        behind_curtain: bool,
    ) -> bool {
        if reserved_verts == 0 || dead_verts == 0 {
            return false;
        }
        let frag_over = (dead_verts as u64).saturating_mul(100)
            > (reserved_verts as u64).saturating_mul(Self::FRAGMENTATION_THRESHOLD_PCT);
        frag_over && (behind_curtain || frame_headroom_us > Self::MIN_OPTIMIZE_HEADROOM_US)
    }

    /// Sanitizes an instance scale for `BatchedMesh.setMatrixAt` (which rejects negative/zero/NaN
    /// scales): guarantees a finite return value `>= 1e-4`.
    #[inline]
    pub fn sanitize_instance_scale(scale: f32) -> f32 {
        if !scale.is_finite() {
            if scale == f32::INFINITY {
                return Self::MAX_INF_FALLBACK_SCALE;
            }
            return Self::MIN_INSTANCE_SCALE;
        }
        if scale < Self::MIN_INSTANCE_SCALE {
            Self::MIN_INSTANCE_SCALE
        } else {
            scale
        }
    }

    /// Sanitizes a 3D `(x, y, z)` scale vector component-wise.
    #[inline]
    pub fn sanitize_scale_vec3(scale: [f32; 3]) -> [f32; 3] {
        [
            Self::sanitize_instance_scale(scale[0]),
            Self::sanitize_instance_scale(scale[1]),
            Self::sanitize_instance_scale(scale[2]),
        ]
    }
}

#[inline]
const fn max3_u32(a: u32, b: u32, c: u32) -> u32 {
    let ab = if a >= b { a } else { b };
    if ab >= c {
        ab
    } else {
        c
    }
}

#[inline]
const fn reserve_plus_10_pct(v: u32) -> u32 {
    if v == 0 {
        return 0;
    }
    let scaled = (v as u64).saturating_mul(11).saturating_add(9) / 10;
    if scaled > u32::MAX as u64 {
        u32::MAX
    } else {
        scaled as u32
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn handle_niche_and_packing() {
        assert_eq!(core::mem::size_of::<PolishHandle>(), 4);
        assert_eq!(core::mem::size_of::<Option<PolishHandle>>(), 4);

        let h0 = PolishHandle::new(0, 1).expect("index 0 with gen 1 must be non-zero");
        assert_eq!(h0.index(), 0);
        assert_eq!(h0.generation(), 1);
        assert_eq!(PolishHandle::from_raw(h0.to_raw()), Some(h0));

        assert_eq!(PolishHandle::new(0, 0), None);
        assert_eq!(PolishHandle::new(PolishHandle::MAX_INDEX as u32, 1), None);
        assert_eq!(PolishHandle::new(5, PolishHandle::GEN_MASK + 1), None);
        assert_eq!(PolishHandle::from_raw(0), None);
        assert_eq!(PolishHandle::from_raw(123), None);
    }

    #[test]
    fn handle_pool_aba_rejection_and_generation_wrap() {
        let mut pool: HandlePool<u64, 4> = HandlePool::new();
        let h1 = pool.alloc(10).unwrap();
        let h2 = pool.alloc(20).unwrap();
        assert_eq!(pool.len(), 2);
        assert_eq!(pool.get(h1), Some(&10));
        assert_eq!(pool.get(h2), Some(&20));

        assert_eq!(pool.free(h1), Some(10));
        // Stale ABA lookup and double-free must fail cleanly.
        assert_eq!(pool.get(h1), None);
        assert_eq!(pool.get_mut(h1), None);
        assert_eq!(pool.free(h1), None);
        assert!(!pool.contains(h1));

        // Reallocate same slot -> must get incremented generation != h1.generation().
        let h1_reused = pool.alloc(99).unwrap();
        assert_eq!(h1_reused.index(), h1.index());
        assert_eq!(h1_reused.generation(), 2);
        assert_ne!(h1_reused, h1);
        assert_eq!(pool.get(h1), None);
        assert_eq!(pool.get(h1_reused), Some(&99));

        // Wrap generation all the way past 4095 -> must skip 0 and land on 1.
        let mut cur = h1_reused;
        for cycle in 2..=PolishHandle::GEN_MASK {
            assert_eq!(cur.generation(), cycle);
            assert_eq!(pool.free(cur), Some(99));
            cur = pool.alloc(99).unwrap();
        }
        assert_eq!(cur.generation(), 1);
        assert_ne!(cur.to_raw(), 0);
    }

    #[test]
    fn handle_pool_capacity_and_dense_iteration() {
        let mut pool: HandlePool<u32, 3> = HandlePool::new();
        let a = pool.alloc(100).unwrap();
        let b = pool.alloc(200).unwrap();
        let c = pool.alloc(300).unwrap();
        assert_eq!(pool.alloc(400), Err(400));

        assert_eq!(pool.free(b), Some(200));
        assert_eq!(pool.len(), 2);

        // Remaining dense items must both be accessible and mutated cleanly.
        for (_h, v) in pool.iter_mut() {
            *v += 1;
        }
        assert_eq!(pool.get(a), Some(&101));
        assert_eq!(pool.get(c), Some(&301));
        assert_eq!(pool.get(b), None);

        pool.clear();
        assert!(pool.is_empty());
        assert_eq!(pool.get(a), None);
        assert_eq!(pool.get(c), None);
    }

    #[test]
    fn double_buffered_arena_alignment_and_exhaustion() {
        let mut arena: DoubleBufferedArena<64> = DoubleBufferedArena::new();
        assert_eq!(arena.capacity(), 64);

        // Non-power-of-two alignments must return None without panic or advancing cursor.
        assert!(arena.alloc_bytes(4, 0).is_none());
        assert!(arena.alloc_bytes(4, 3).is_none());
        assert_eq!(arena.active_used(), 0);

        let a = arena.alloc_bytes(3, 1).unwrap();
        a.copy_from_slice(&[1, 2, 3]);
        assert_eq!(arena.active_used(), 3);

        let b = arena.alloc_bytes(16, 16).unwrap();
        assert_eq!((b.as_ptr() as usize) % 16, 0);
        b[0] = 42;
        assert_eq!(arena.active_used(), 32);

        // Exhausting remaining 32 bytes must fail without corrupting cursor.
        assert!(arena.alloc_bytes(33, 1).is_none());
        assert_eq!(arena.active_used(), 32);
        assert!(arena.alloc_zeroed_bytes(32, 16).is_some());
        assert_eq!(arena.active_used(), 64);

        // Swap resets new write buffer while preserving previous slice.
        arena.swap_and_reset();
        assert_eq!(arena.active_used(), 0);
        assert_eq!(arena.previous_slice().len(), 64);
        assert_eq!(arena.previous_slice()[0], 1);
    }

    #[test]
    fn batched_mesh_guard_math() {
        assert_eq!(
            BatchedMeshGuard::compute_reserved_counts([1000, 500, 100], [3000, 1200, 300]),
            (1100, 3300)
        );
        assert_eq!(
            BatchedMeshGuard::compute_reserved_counts([101, 0, 0], [0, 0, 0]),
            (112, 0)
        );
        assert_eq!(
            BatchedMeshGuard::compute_reserved_counts([u32::MAX, 0, 0], [0, 0, 0]),
            (u32::MAX, 0)
        );

        assert!(!BatchedMeshGuard::should_optimize(35, 100, 10_000));
        assert!(!BatchedMeshGuard::should_optimize(40, 100, 6_000));
        assert!(BatchedMeshGuard::should_optimize(36, 100, 6_001));
        assert!(BatchedMeshGuard::should_optimize_with_curtain(
            36, 100, 0, true
        ));
        assert!(!BatchedMeshGuard::should_optimize_with_curtain(
            0, 100, 0, true
        ));

        assert_eq!(BatchedMeshGuard::sanitize_instance_scale(-5.0), 1.0e-4);
        assert_eq!(BatchedMeshGuard::sanitize_instance_scale(0.0), 1.0e-4);
        assert_eq!(BatchedMeshGuard::sanitize_instance_scale(f32::NAN), 1.0e-4);
        assert_eq!(
            BatchedMeshGuard::sanitize_instance_scale(f32::NEG_INFINITY),
            1.0e-4
        );
        let pos_inf = BatchedMeshGuard::sanitize_instance_scale(f32::INFINITY);
        assert!(pos_inf.is_finite() && pos_inf >= 1.0e-4);
        assert_eq!(BatchedMeshGuard::sanitize_instance_scale(2.5), 2.5);
    }
}
