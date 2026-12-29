//! 3-Level Hierarchical Bitset (`HiBitSet64`) for O(1) Empty-Block Skipping & Set Joins.
//!
//! Designed for `Chunk4` (`v128` 4-lane) AoSoA tables up to `65,536` entities (`16,384` `Chunk4`s).
//! Ref: Richard Fabian, *Data-Oriented Design* (Ch. 4 *Existential Processing*, Ch. 8 §8.10 *Joins as intersections*).

/// Maximum addressable entities per `HiBitSet64` (`65,536`).
pub const HIBITSET_MAX_ENTITIES: usize = 65_536;
/// Number of `Chunk4` blocks covered (`65,536 / 4 = 16,384`).
pub const HIBITSET_MAX_CHUNKS4: usize = HIBITSET_MAX_ENTITIES / 4;

const L0_ENTITY_WORDS: usize = HIBITSET_MAX_ENTITIES / 64; // 1024 words (8 KiB)
const L1_ENTITY_WORDS: usize = L0_ENTITY_WORDS / 64; // 16 words (128 B = 2 cache lines)
const L0_CHUNK_WORDS: usize = HIBITSET_MAX_CHUNKS4 / 64; // 256 words (2 KiB)
const L1_CHUNK_WORDS: usize = L0_CHUNK_WORDS / 64; // 4 words (32 B)

/// Cache-aligned 3-level hierarchical bitset supporting both fine per-entity
/// iteration and 4-wide `Chunk4` SIMD nibble-mask joins.
#[repr(C, align(64))]
#[derive(Clone)]
pub struct HiBitSet64 {
    /// 1 bit per entity (`0..65,536`). Each `u64` holds 16 contiguous 4-bit `Chunk4` nibbles!
    l0_entities: [u64; L0_ENTITY_WORDS],
    /// 1 bit per `Chunk4` (`0..16,384`): bit `c` is `1` iff any of entities `4c..4c+4` is set.
    l0_chunks: [u64; L0_CHUNK_WORDS],
    /// Summary of `l0_entities` (`16 * 64 = 1024` bits).
    l1_entities: [u64; L1_ENTITY_WORDS],
    /// Summary of `l0_chunks` (`4 * 64 = 256` bits).
    l1_chunks: [u64; L1_CHUNK_WORDS],
    /// Root 16-bit summary of `l1_entities`.
    l2_root: u16,
    /// Root 4-bit summary of `l1_chunks`.
    l2_chunk_root: u8,
    _pad: u8,
    /// Exact set entity popcount.
    len: u32,
}

impl Default for HiBitSet64 {
    #[inline]
    fn default() -> Self {
        Self::new()
    }
}

impl HiBitSet64 {
    #[inline]
    pub const fn new() -> Self {
        Self {
            l0_entities: [0u64; L0_ENTITY_WORDS],
            l0_chunks: [0u64; L0_CHUNK_WORDS],
            l1_entities: [0u64; L1_ENTITY_WORDS],
            l1_chunks: [0u64; L1_CHUNK_WORDS],
            l2_root: 0,
            l2_chunk_root: 0,
            _pad: 0,
            len: 0,
        }
    }

    #[inline]
    pub fn clear(&mut self) {
        self.l0_entities.fill(0);
        self.l0_chunks.fill(0);
        self.l1_entities.fill(0);
        self.l1_chunks.fill(0);
        self.l2_root = 0;
        self.l2_chunk_root = 0;
        self.len = 0;
    }

    #[inline(always)]
    pub const fn len(&self) -> u32 {
        self.len
    }

    #[inline(always)]
    pub const fn is_empty(&self) -> bool {
        self.len == 0
    }

    #[inline(always)]
    pub const fn contains(&self, entity_id: u32) -> bool {
        let idx = entity_id as usize;
        if idx >= HIBITSET_MAX_ENTITIES {
            return false;
        }
        (self.l0_entities[idx >> 6] & (1u64 << (idx & 63))) != 0
    }

    #[inline(always)]
    pub const fn chunk_nibble(&self, chunk_idx: usize) -> u8 {
        let w0 = chunk_idx >> 4;
        if w0 >= L0_ENTITY_WORDS {
            return 0;
        }
        let nibble_shift = (chunk_idx & 15) * 4;
        ((self.l0_entities[w0] >> nibble_shift) & 0xF) as u8
    }

    /// Inserts `entity_id` (`0..65,536`). Returns `true` if newly inserted.
    #[inline]
    pub fn insert(&mut self, entity_id: u32) -> bool {
        let idx = entity_id as usize;
        if idx >= HIBITSET_MAX_ENTITIES {
            return false;
        }
        let w0 = idx >> 6;
        let b0 = 1u64 << (idx & 63);
        let prev = self.l0_entities[w0];
        if (prev & b0) != 0 {
            return false;
        }
        self.l0_entities[w0] = prev | b0;
        self.len += 1;

        let w1 = w0 >> 6;
        self.l1_entities[w1] |= 1u64 << (w0 & 63);
        self.l2_root |= 1u16 << w1;

        let chunk_idx = idx >> 2;
        let cw0 = chunk_idx >> 6;
        self.l0_chunks[cw0] |= 1u64 << (chunk_idx & 63);
        let cw1 = cw0 >> 6;
        self.l1_chunks[cw1] |= 1u64 << (cw0 & 63);
        self.l2_chunk_root |= 1u8 << cw1;
        true
    }

    /// Removes `entity_id`. Returns `true` if it was previously present.
    #[inline]
    pub fn remove(&mut self, entity_id: u32) -> bool {
        let idx = entity_id as usize;
        if idx >= HIBITSET_MAX_ENTITIES {
            return false;
        }
        let w0 = idx >> 6;
        let b0 = 1u64 << (idx & 63);
        let prev = self.l0_entities[w0];
        if (prev & b0) == 0 {
            return false;
        }
        let next = prev & !b0;
        self.l0_entities[w0] = next;
        self.len -= 1;

        if next == 0 {
            let w1 = w0 >> 6;
            self.l1_entities[w1] &= !(1u64 << (w0 & 63));
            if self.l1_entities[w1] == 0 {
                self.l2_root &= !(1u16 << w1);
            }
        }

        let chunk_idx = idx >> 2;
        let nibble_shift = (chunk_idx & 15) * 4;
        if ((next >> nibble_shift) & 0xF) == 0 {
            let cw0 = chunk_idx >> 6;
            self.l0_chunks[cw0] &= !(1u64 << (chunk_idx & 63));
            if self.l0_chunks[cw0] == 0 {
                let cw1 = cw0 >> 6;
                self.l1_chunks[cw1] &= !(1u64 << (cw0 & 63));
                if self.l1_chunks[cw1] == 0 {
                    self.l2_chunk_root &= !(1u8 << cw1);
                }
            }
        }
        true
    }

    /// Bulk-inserts a contiguous half-open range `[start .. start + count)`.
    pub fn insert_range(&mut self, start: u32, count: u32) {
        let end = (start.saturating_add(count) as usize).min(HIBITSET_MAX_ENTITIES);
        let mut i = start as usize;
        while i < end {
            if (i & 63) == 0 && (i + 64) <= end {
                let w0 = i >> 6;
                let added = (!self.l0_entities[w0]).count_ones();
                if added > 0 {
                    self.l0_entities[w0] = u64::MAX;
                    self.len += added;
                    let w1 = w0 >> 6;
                    self.l1_entities[w1] |= 1u64 << (w0 & 63);
                    self.l2_root |= 1u16 << w1;

                    // 64 entities = 16 aligned Chunk4 blocks inside one `l0_chunks` word
                    let cw0 = w0 >> 2;
                    self.l0_chunks[cw0] |= 0xFFFFu64 << ((w0 & 3) * 16);
                    let cw1 = cw0 >> 6;
                    self.l1_chunks[cw1] |= 1u64 << (cw0 & 63);
                    self.l2_chunk_root |= 1u8 << cw1;
                }
                i += 64;
            } else {
                self.insert(i as u32);
                i += 1;
            }
        }
    }

    /// Returns the 4-bit active lane mask (`0b0000..=0b1111`) for `chunk_idx` (`0..16,384`),
    /// returning `0` if `chunk_idx` is out of bounds.
    #[inline(always)]
    pub const fn chunk4_lane_mask(&self, chunk_idx: usize) -> u8 {
        if chunk_idx >= HIBITSET_MAX_CHUNKS4 {
            return 0;
        }
        let w0 = chunk_idx >> 4;
        let shift = (chunk_idx & 15) * 4;
        ((self.l0_entities[w0] >> shift) & 0xF) as u8
    }

    /// Iterates every set entity ID in ascending order using hardware `ctz` (`trailing_zeros`),
    /// skipping 4,096 empty entities per L1 bit and 64 empty entities per L0 word in 1 cycle.
    #[inline]
    pub fn for_each_entity(&self, mut f: impl FnMut(u32)) {
        let mut root = self.l2_root as u32;
        while root != 0 {
            let w1 = root.trailing_zeros() as usize;
            root &= root - 1;
            let mut l1 = self.l1_entities[w1];
            while l1 != 0 {
                let b1 = l1.trailing_zeros() as usize;
                l1 &= l1 - 1;
                let w0 = (w1 << 6) | b1;
                let mut l0 = self.l0_entities[w0];
                let base_id = (w0 << 6) as u32;
                while l0 != 0 {
                    let b0 = l0.trailing_zeros();
                    l0 &= l0 - 1;
                    f(base_id | b0);
                }
            }
        }
    }

    /// Iterates all non-empty `Chunk4` indices `(chunk_idx, lane_mask_4bit)` in `self`.
    ///
    /// Extracts up to 16 4-bit `Chunk4` nibbles directly from each register-cached `l0_entities[w0]`
    /// word (with a branchless full-word fast path when `word == u64::MAX`), avoiding 15/16 redundant
    /// memory reloads and bounds checks across dense 50k-entity scans.
    #[inline]
    pub fn for_each_chunk4(&self, mut f: impl FnMut(usize, u8)) {
        let mut root = self.l2_root as u32;
        while root != 0 {
            let w1 = root.trailing_zeros() as usize;
            root &= root - 1;
            let mut l1 = self.l1_entities[w1];
            while l1 != 0 {
                let b1 = l1.trailing_zeros() as usize;
                l1 &= l1 - 1;
                let w0 = (w1 << 6) | b1;
                let mut word = self.l0_entities[w0];
                let base_chunk = w0 << 4;
                if word == u64::MAX {
                    for nibble_idx in 0..16 {
                        f(base_chunk | nibble_idx, 0b1111);
                    }
                } else {
                    while word != 0 {
                        let nibble_idx = (word.trailing_zeros() as usize) >> 2;
                        let shift = nibble_idx << 2;
                        let mask = ((word >> shift) & 0xF) as u8;
                        word &= !(0xFu64 << shift);
                        f(base_chunk | nibble_idx, mask);
                    }
                }
            }
        }
    }

    /// O(1)-skipping set-intersection join over two `HiBitSet64` masks (`self & other`),
    /// yielding `(chunk_idx, intersected_4bit_lane_mask)` for every `Chunk4` with >= 1 common entity.
    #[inline]
    pub fn for_each_joined_chunk4(&self, other: &Self, mut f: impl FnMut(usize, u8)) {
        let mut root = (self.l2_chunk_root & other.l2_chunk_root) as u32;
        while root != 0 {
            let cw1 = root.trailing_zeros() as usize;
            root &= root - 1;
            let mut l1 = self.l1_chunks[cw1] & other.l1_chunks[cw1];
            while l1 != 0 {
                let cb1 = l1.trailing_zeros() as usize;
                l1 &= l1 - 1;
                let cw0 = (cw1 << 6) | cb1;
                let mut l0 = self.l0_chunks[cw0] & other.l0_chunks[cw0];
                let base_chunk = cw0 << 6;
                while l0 != 0 {
                    let cb0 = l0.trailing_zeros() as usize;
                    l0 &= l0 - 1;
                    let chunk_idx = base_chunk | cb0;
                    let mask = self.chunk4_lane_mask(chunk_idx) & other.chunk4_lane_mask(chunk_idx);
                    if mask != 0 {
                        f(chunk_idx, mask);
                    }
                }
            }
        }
    }
}
