//! `#![no_std]` `#![forbid(unsafe_code)]` Unified Streaming Residency Planner (`DT-SIEVE` + `2Q-SIEVE!`) (`streaming.rs`).
//!
//! Unifies KTX2 textures, GLB meshes, and static chunk LODs under a single GPU VRAM budget with:
//! - Deterministic `2048`-slot open-addressed Fibonacci hash index (`0` allocs, backward-shift delete)
//! - `512`-entry set-associative ghost ring (scan resistance)
//! - `64`-entry deferred retirement ring (`retire_delay = 3` frames to prevent WebGPU UAF)
//! - Causal mean `T_t` dual-threshold `tau_dual(L)` (`0 | 1 | 2`) with `O(1)` hit updates
//! - Watermark hysteresis (`90%` trigger -> `78%` target, `min_residency_frames = 30`)
//! - Bounded `max_in_flight_uploads` (`2` desktop / `1` mobile)

const NONE_U16: u16 = u16::MAX;
const HASH_CAP: usize = 2048;
const HASH_MASK: usize = HASH_CAP - 1;
const GHOST_SETS: usize = 128;
const GHOST_WAYS: usize = 4;
const GHOST_TOTAL: usize = GHOST_SETS * GHOST_WAYS; // 512 entries
const RETIRE_CAP: usize = 64;
const CMD_CAP: usize = 128;

const META_OCCUPIED: u8 = 1 << 0;
const META_IN_FLIGHT: u8 = 1 << 1;
const META_PENDING_LOAD: u8 = 1 << 2;
const META_PENDING_UPGRADE: u8 = 1 << 3;
const META_DESIRED_TIER_SHIFT: u8 = 4;
const META_DESIRED_TIER_MASK: u8 = 0b11 << META_DESIRED_TIER_SHIFT;

/// Residency command flags (`POLISH_RESIDENCY_FLAG_*`).
pub const RESIDENCY_FLAG_PINNED: u16 = 1 << 0;
pub const RESIDENCY_FLAG_CHUNK_LOD: u16 = 1 << 1;
pub const RESIDENCY_FLAG_KTX2_TEX: u16 = 1 << 2;
pub const RESIDENCY_FLAG_GLB_MESH: u16 = 1 << 3;

/// Default deferred GPU `.dispose()` delay in frames (`3`).
pub const DEFAULT_RETIRE_DELAY_FRAMES: u32 = 3;
/// Default minimum residency dwell frames before an unpinned asset can be evicted (`30`).
pub const DEFAULT_MIN_RESIDENCY_FRAMES: u32 = 30;
/// High watermark triggering eviction (`90%` of budget).
pub const WATERMARK_TRIGGER_PCT: u64 = 90;
/// Low watermark eviction target (`78%` of budget).
pub const WATERMARK_TARGET_PCT: u64 = 78;

/// Planner command opcodes (`POLISH_RESIDENCY_OP_*`).
#[repr(u8)]
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum ResidencyOp {
    None = 0,
    Load = 1,
    UpgradeLod = 2,
    DowngradeLod = 3,
    Evict = 4,
    RetireDispose = 5,
}

/// Bounded 16-byte residency command emitted by [`ResidencyPlanner2QSieve`].
#[repr(C)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ResidencyCommand {
    pub asset_id: u32,
    pub op: ResidencyOp,
    pub target_tier: u8,
    pub flags: u16,
    pub est_bytes: u32,
    pub priority_q16: u32,
}

const _: () = assert!(core::mem::size_of::<ResidencyCommand>() == 16);

impl ResidencyCommand {
    pub const ZEROED: Self = Self {
        asset_id: 0,
        op: ResidencyOp::None,
        target_tier: 0,
        flags: 0,
        est_bytes: 0,
        priority_q16: 0,
    };
}

/// Tracked GPU residency descriptor stored in [`ResidencyPlanner2QSieve`].
#[repr(C)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ResidencySlot {
    pub asset_id: u32,
    pub est_bytes: u32,
    pub last_touch_frame: u32,
    pub priority_q16: u32,
    pub flags: u16,
    pub tier: u8,
    pub counter: u8,
    pub in_hot: bool,
    pub resident: bool,
}

const _: () = assert!(core::mem::size_of::<ResidencySlot>() == 24);

impl ResidencySlot {
    const EMPTY: Self = Self {
        asset_id: 0,
        est_bytes: 0,
        last_touch_frame: 0,
        priority_q16: 0,
        flags: 0,
        tier: 0,
        counter: 0,
        in_hot: false,
        resident: false,
    };
}

#[derive(Clone, Copy, Debug)]
struct GhostEntry {
    asset_id: u32,
    evict_frame: u32,
    valid: bool,
}

impl GhostEntry {
    const EMPTY: Self = Self {
        asset_id: 0,
        evict_frame: 0,
        valid: false,
    };
}

#[derive(Clone, Copy, Debug)]
struct RetireEntry {
    asset_id: u32,
    est_bytes: u32,
    retire_frame: u32,
    flags: u16,
    tier: u8,
    active: bool,
}

impl RetireEntry {
    const EMPTY: Self = Self {
        asset_id: 0,
        est_bytes: 0,
        retire_frame: 0,
        flags: 0,
        tier: 0,
        active: false,
    };
}

/// Outcome returned when touching an asset in the planner.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TouchOutcome {
    Hit { in_hot: bool, resident: bool },
    Miss { ghost_hit: bool },
}

/// Fixed-memory `2Q-SIEVE!` + Dual-Threshold SIEVE (`DT-SIEVE`) GPU streaming residency planner.
pub struct ResidencyPlanner2QSieve<const CAP: usize = 1024> {
    slots: [ResidencySlot; CAP],
    prev: [u16; CAP],
    next: [u16; CAP],
    slot_meta: [u8; CAP],
    hash_table: [u16; HASH_CAP], // 0 = empty, slot_idx + 1 = occupied
    ghosts: [GhostEntry; GHOST_TOTAL],
    ghost_cursors: [u8; GHOST_SETS],
    retire_ring: [RetireEntry; RETIRE_CAP],
    cmd_ring: [ResidencyCommand; CMD_CAP],
    cmd_len: usize,

    free_head: u16,
    virgin_head: usize,
    live_count: usize,

    cold_head: u16,
    cold_tail: u16,
    cold_count: usize,
    cold_bytes: u64,

    hot_head: u16,
    hot_tail: u16,
    hot_hand: u16,
    hot_count: usize,
    hot_bytes: u64,

    frame_index: u32,
    vram_budget_bytes: u64,
    vram_used_bytes: u64,
    in_flight_bytes: u64,
    in_flight_uploads: u32,
    max_in_flight_uploads: u32,
    retire_delay_frames: u32,
    min_residency_frames: u32,

    sample_size_sum: u64,
    sample_count: u64,
    total_evictions: u32,
    total_hits: u64,
    total_misses: u64,
}

impl<const CAP: usize> ResidencyPlanner2QSieve<CAP> {
    /// Creates a new planner with `vram_budget_bytes` (`mobile` caps in-flight uploads to `1`,
    /// desktop to `2`).
    pub const fn new(vram_budget_bytes: u64, mobile: bool) -> Self {
        Self {
            slots: [ResidencySlot::EMPTY; CAP],
            prev: [NONE_U16; CAP],
            next: [NONE_U16; CAP],
            slot_meta: [0; CAP],
            hash_table: [0; HASH_CAP],
            ghosts: [GhostEntry::EMPTY; GHOST_TOTAL],
            ghost_cursors: [0; GHOST_SETS],
            retire_ring: [RetireEntry::EMPTY; RETIRE_CAP],
            cmd_ring: [ResidencyCommand::ZEROED; CMD_CAP],
            cmd_len: 0,
            free_head: NONE_U16,
            virgin_head: 0,
            live_count: 0,
            cold_head: NONE_U16,
            cold_tail: NONE_U16,
            cold_count: 0,
            cold_bytes: 0,
            hot_head: NONE_U16,
            hot_tail: NONE_U16,
            hot_hand: NONE_U16,
            hot_count: 0,
            hot_bytes: 0,
            frame_index: 0,
            vram_budget_bytes,
            vram_used_bytes: 0,
            in_flight_bytes: 0,
            in_flight_uploads: 0,
            max_in_flight_uploads: if mobile { 1 } else { 2 },
            retire_delay_frames: DEFAULT_RETIRE_DELAY_FRAMES,
            min_residency_frames: DEFAULT_MIN_RESIDENCY_FRAMES,
            sample_size_sum: 0,
            sample_count: 0,
            total_evictions: 0,
            total_hits: 0,
            total_misses: 0,
        }
    }

    /// Maximum tracked asset capacity (`min(CAP, 1536)` to guarantee hash load `<= 75%`).
    #[inline]
    pub const fn effective_capacity(&self) -> usize {
        if CAP <= 1536 {
            CAP
        } else {
            1536
        }
    }

    /// Resets all tracked slots, ghost history, retire queue, and counters.
    pub fn reset(&mut self, vram_budget_bytes: u64, mobile: bool) {
        *self = Self::new(vram_budget_bytes, mobile);
    }

    /// Updates the VRAM budget ceiling in bytes.
    #[inline]
    pub fn set_vram_budget_bytes(&mut self, vram_budget_bytes: u64) {
        self.vram_budget_bytes = vram_budget_bytes;
    }

    /// Configures mobile/desktop concurrency (`1` mobile, `2` desktop).
    #[inline]
    pub fn set_mobile(&mut self, mobile: bool) {
        self.max_in_flight_uploads = if mobile { 1 } else { 2 };
    }

    /// Configures maximum concurrent host uploads (`0` preserves current setting).
    #[inline]
    pub fn set_max_in_flight_uploads(&mut self, max_in_flight: u32) {
        if max_in_flight > 0 {
            self.max_in_flight_uploads = max_in_flight.min(CMD_CAP as u32);
        }
    }

    /// Sets custom `min_residency_frames` dwell guard (`30` default).
    #[inline]
    pub fn set_min_residency_frames(&mut self, frames: u32) {
        self.min_residency_frames = frames;
    }

    /// Sets custom deferred GPU retirement delay (`3` default).
    #[inline]
    pub fn set_retire_delay_frames(&mut self, frames: u32) {
        self.retire_delay_frames = frames;
    }

    /// Current causal mean asset byte size `T_t` used by `DT-SIEVE`.
    #[inline]
    pub fn causal_mean_bytes(&self) -> u64 {
        if let Some(mean) = self.sample_size_sum.checked_div(self.sample_count) {
            mean.max(1)
        } else {
            1
        }
    }

    /// Dual-threshold SIEVE counter assignment (`2` if `L < T_t`, `1` if `T_t <= L < 2*T_t`, `0` otherwise).
    #[inline]
    pub fn tau_dual(&self, est_bytes: u32) -> u8 {
        let t = self.causal_mean_bytes();
        let l = est_bytes as u64;
        if l < t {
            2
        } else if l < t.saturating_mul(2) {
            1
        } else {
            0
        }
    }

    /// Touches or admits `asset_id` (`O(1)` hash lookup, zero list mutation on Hot hit).
    ///
    /// - Existing Hot hits refresh `counter = tau_dual(L)` in `O(1)` without moving list nodes.
    /// - Existing Cold hits promote eligibility (`counter = tau_dual(L).max(1)`) unless guarded
    ///   as a single oversized item (`est_bytes > budget / 4`).
    /// - Misses admit to Hot on ghost-ring hit, else to Cold FIFO.
    pub fn touch(
        &mut self,
        asset_id: u32,
        est_bytes: u32,
        target_tier: u8,
        flags: u16,
        priority_q16: u32,
    ) -> TouchOutcome {
        self.touch_internal(asset_id, est_bytes, target_tier, flags, priority_q16, false)
    }

    /// Touches or admits `asset_id` and immediately marks it GPU-resident (for pre-loaded boot
    /// assets or synchronous cache residency modeling).
    pub fn touch_resident(
        &mut self,
        asset_id: u32,
        est_bytes: u32,
        target_tier: u8,
        flags: u16,
        priority_q16: u32,
    ) -> TouchOutcome {
        self.touch_internal(asset_id, est_bytes, target_tier, flags, priority_q16, true)
    }

    fn touch_internal(
        &mut self,
        asset_id: u32,
        est_bytes: u32,
        target_tier: u8,
        flags: u16,
        priority_q16: u32,
        immediate_resident: bool,
    ) -> TouchOutcome {
        let clamped_tier = target_tier.min(2);
        if let Some(slot_idx) = self.hash_find(asset_id) {
            self.total_hits = self.total_hits.saturating_add(1);
            let tau = self.tau_dual(
                self.slots
                    .get(slot_idx)
                    .map(|s| s.est_bytes)
                    .unwrap_or(est_bytes),
            );
            let oversized = self.is_oversized_item(
                self.slots
                    .get(slot_idx)
                    .map(|s| s.est_bytes)
                    .unwrap_or(est_bytes),
            );
            let frame = self.frame_index;
            let (in_hot, resident, need_upgrade) = {
                let Some(slot) = self.slots.get_mut(slot_idx) else {
                    return TouchOutcome::Hit {
                        in_hot: false,
                        resident: false,
                    };
                };
                slot.last_touch_frame = frame;
                slot.priority_q16 = priority_q16;
                slot.flags = flags;
                if slot.in_hot {
                    // Pure O(1) DT-SIEVE hit: no linked-list mutation.
                    slot.counter = tau;
                } else if !oversized {
                    slot.counter = tau.max(1);
                } else {
                    slot.counter = 0;
                }
                if immediate_resident && !slot.resident {
                    slot.resident = true;
                    self.vram_used_bytes =
                        self.vram_used_bytes.saturating_add(slot.est_bytes as u64);
                    if slot.in_hot {
                        self.hot_bytes = self.hot_bytes.saturating_add(slot.est_bytes as u64);
                    } else {
                        self.cold_bytes = self.cold_bytes.saturating_add(slot.est_bytes as u64);
                    }
                }
                let upgrade = slot.resident && clamped_tier < slot.tier;
                (slot.in_hot, slot.resident, upgrade)
            };

            if let Some(meta) = self.slot_meta.get_mut(slot_idx) {
                *meta = (*meta & !META_DESIRED_TIER_MASK)
                    | ((clamped_tier << META_DESIRED_TIER_SHIFT) & META_DESIRED_TIER_MASK);
                if need_upgrade && (*meta & META_IN_FLIGHT) == 0 {
                    *meta |= META_PENDING_UPGRADE;
                }
                if immediate_resident {
                    *meta &= !(META_PENDING_LOAD | META_IN_FLIGHT);
                }
            }
            return TouchOutcome::Hit { in_hot, resident };
        }

        self.total_misses = self.total_misses.saturating_add(1);
        self.record_size_sample(est_bytes);

        let ghost_hit = self.ghost_take(asset_id);
        let tau = self.tau_dual(est_bytes);

        let Some(slot_idx) = self.alloc_slot_evicting_if_full() else {
            return TouchOutcome::Miss { ghost_hit };
        };

        let enter_hot = ghost_hit;
        let frame = self.frame_index;
        if let Some(slot) = self.slots.get_mut(slot_idx) {
            *slot = ResidencySlot {
                asset_id,
                est_bytes,
                last_touch_frame: frame,
                priority_q16,
                flags,
                tier: clamped_tier,
                counter: if enter_hot { tau } else { 0 },
                in_hot: enter_hot,
                resident: immediate_resident,
            };
        }

        if let Some(meta) = self.slot_meta.get_mut(slot_idx) {
            let load_flag = if immediate_resident {
                0
            } else {
                META_PENDING_LOAD
            };
            *meta = META_OCCUPIED
                | load_flag
                | ((clamped_tier << META_DESIRED_TIER_SHIFT) & META_DESIRED_TIER_MASK);
        }

        self.hash_insert(asset_id, slot_idx);
        if enter_hot {
            self.link_hot_head(slot_idx);
            if immediate_resident {
                self.hot_bytes = self.hot_bytes.saturating_add(est_bytes as u64);
            }
        } else {
            self.link_cold_head(slot_idx);
            if immediate_resident {
                self.cold_bytes = self.cold_bytes.saturating_add(est_bytes as u64);
            }
        }

        if immediate_resident {
            self.vram_used_bytes = self.vram_used_bytes.saturating_add(est_bytes as u64);
        }

        TouchOutcome::Miss { ghost_hit }
    }

    /// Confirms that a previously issued `Load` or `UpgradeLod` command completed on the host.
    pub fn complete_upload(&mut self, asset_id: u32, actual_bytes: Option<u32>) -> bool {
        let Some(slot_idx) = self.hash_find(asset_id) else {
            return false;
        };
        let Some(meta) = self.slot_meta.get_mut(slot_idx) else {
            return false;
        };
        let was_in_flight = (*meta & META_IN_FLIGHT) != 0;
        let desired_tier = (*meta & META_DESIRED_TIER_MASK) >> META_DESIRED_TIER_SHIFT;
        *meta &= !(META_IN_FLIGHT | META_PENDING_LOAD | META_PENDING_UPGRADE);

        let Some(slot) = self.slots.get_mut(slot_idx) else {
            return false;
        };
        let old_bytes = slot.est_bytes;
        let new_bytes = actual_bytes.unwrap_or(old_bytes);

        if was_in_flight {
            self.in_flight_uploads = self.in_flight_uploads.saturating_sub(1);
            self.in_flight_bytes = self.in_flight_bytes.saturating_sub(old_bytes as u64);
        }

        if !slot.resident {
            slot.resident = true;
            slot.est_bytes = new_bytes;
            slot.tier = desired_tier;
            self.vram_used_bytes = self.vram_used_bytes.saturating_add(new_bytes as u64);
            if slot.in_hot {
                self.hot_bytes = self.hot_bytes.saturating_add(new_bytes as u64);
            } else {
                self.cold_bytes = self.cold_bytes.saturating_add(new_bytes as u64);
            }
        } else {
            // Adjust byte delta on LOD upgrade.
            slot.est_bytes = new_bytes;
            slot.tier = desired_tier;
            if new_bytes >= old_bytes {
                let delta = (new_bytes - old_bytes) as u64;
                self.vram_used_bytes = self.vram_used_bytes.saturating_add(delta);
                if slot.in_hot {
                    self.hot_bytes = self.hot_bytes.saturating_add(delta);
                } else {
                    self.cold_bytes = self.cold_bytes.saturating_add(delta);
                }
            } else {
                let delta = (old_bytes - new_bytes) as u64;
                self.vram_used_bytes = self.vram_used_bytes.saturating_sub(delta);
                if slot.in_hot {
                    self.hot_bytes = self.hot_bytes.saturating_sub(delta);
                } else {
                    self.cold_bytes = self.cold_bytes.saturating_sub(delta);
                }
            }
        }

        true
    }

    /// Cancels an in-flight upload (e.g. network abort or fetch error) without leaking quota.
    pub fn cancel_upload(&mut self, asset_id: u32) -> bool {
        let Some(slot_idx) = self.hash_find(asset_id) else {
            return false;
        };
        let Some(meta) = self.slot_meta.get_mut(slot_idx) else {
            return false;
        };
        if (*meta & META_IN_FLIGHT) == 0 {
            return false;
        }
        *meta &= !META_IN_FLIGHT;
        let bytes = self.slots.get(slot_idx).map(|s| s.est_bytes).unwrap_or(0);
        self.in_flight_uploads = self.in_flight_uploads.saturating_sub(1);
        self.in_flight_bytes = self.in_flight_bytes.saturating_sub(bytes as u64);
        true
    }

    /// Advances one frame: emits deferred `RetireDispose` commands, runs watermark-hysteresis
    /// eviction (`90% -> 78%`), and admits highest-priority `Load`/`UpgradeLod` commands up to
    /// `max_in_flight_uploads`. Returns the bounded slice of commands generated this step.
    pub fn step_frame(&mut self) -> &[ResidencyCommand] {
        self.frame_index = self.frame_index.wrapping_add(1);
        self.cmd_len = 0;

        // 1. Drain due deferred retirements (`frame_index >= retire_frame`).
        self.flush_retire_ring();

        // 2. Watermark hysteresis eviction (`> 90%` triggers eviction down to `<= 78%`).
        let trigger_bytes = self.trigger_bytes();
        let target_bytes = self.target_bytes();
        if self.vram_used_bytes > trigger_bytes {
            self.evict_until(target_bytes);
        }

        // 3. Emit priority-ordered Load / UpgradeLod commands up to `max_in_flight_uploads`.
        self.schedule_uploads(trigger_bytes, target_bytes);

        self.cmd_ring.get(..self.cmd_len).unwrap_or(&[])
    }

    /// Copies pending commands produced by [`Self::step_frame`] into `out`, returning count copied.
    pub fn drain_commands(&mut self, out: &mut [ResidencyCommand]) -> usize {
        let count = self.cmd_len.min(out.len());
        if let (Some(src), Some(dst)) = (self.cmd_ring.get(..count), out.get_mut(..count)) {
            dst.copy_from_slice(src);
        }
        self.cmd_len = 0;
        count
    }

    /// Returns a read-only view of a tracked slot by `asset_id`.
    #[inline]
    pub fn get(&self, asset_id: u32) -> Option<&ResidencySlot> {
        let idx = self.hash_find(asset_id)?;
        self.slots.get(idx)
    }

    /// Returns `true` if `asset_id` is currently tracked in either Cold or Hot queue.
    #[inline]
    pub fn contains(&self, asset_id: u32) -> bool {
        self.hash_find(asset_id).is_some()
    }

    /// Returns `true` if `asset_id` is currently in the non-resident ghost ring.
    #[inline]
    pub fn ghost_contains(&self, asset_id: u32) -> bool {
        let set = ghost_set_index(asset_id);
        let base = set * GHOST_WAYS;
        for w in 0..GHOST_WAYS {
            if let Some(entry) = self.ghosts.get(base + w) {
                if entry.valid && entry.asset_id == asset_id {
                    return true;
                }
            }
        }
        false
    }

    #[inline]
    pub const fn vram_used_bytes(&self) -> u64 {
        self.vram_used_bytes
    }

    #[inline]
    pub const fn vram_budget_bytes(&self) -> u64 {
        self.vram_budget_bytes
    }

    #[inline]
    pub const fn in_flight_uploads(&self) -> u32 {
        self.in_flight_uploads
    }

    #[inline]
    pub const fn total_evictions(&self) -> u32 {
        self.total_evictions
    }

    #[inline]
    pub const fn live_count(&self) -> usize {
        self.live_count
    }

    #[inline]
    pub const fn cold_count(&self) -> usize {
        self.cold_count
    }

    #[inline]
    pub const fn hot_count(&self) -> usize {
        self.hot_count
    }

    #[inline]
    pub const fn pending_cmd_count(&self) -> usize {
        self.cmd_len
    }

    #[inline]
    pub const fn total_hits(&self) -> u64 {
        self.total_hits
    }

    #[inline]
    pub const fn total_misses(&self) -> u64 {
        self.total_misses
    }

    #[inline]
    pub const fn frame_index(&self) -> u32 {
        self.frame_index
    }

    #[inline]
    const fn trigger_bytes(&self) -> u64 {
        (self.vram_budget_bytes.saturating_mul(WATERMARK_TRIGGER_PCT)) / 100
    }

    #[inline]
    const fn target_bytes(&self) -> u64 {
        (self.vram_budget_bytes.saturating_mul(WATERMARK_TARGET_PCT)) / 100
    }

    #[inline]
    const fn is_oversized_item(&self, est_bytes: u32) -> bool {
        self.vram_budget_bytes > 0 && (est_bytes as u64) > (self.vram_budget_bytes / 4)
    }

    fn record_size_sample(&mut self, est_bytes: u32) {
        if self.sample_count >= 1_000_000 {
            self.sample_size_sum /= 2;
            self.sample_count /= 2;
        }
        self.sample_size_sum = self
            .sample_size_sum
            .saturating_add((est_bytes as u64).max(1));
        self.sample_count = self.sample_count.saturating_add(1);
    }

    fn push_cmd(&mut self, cmd: ResidencyCommand) {
        if self.cmd_len >= CMD_CAP {
            return;
        }
        if let Some(dst) = self.cmd_ring.get_mut(self.cmd_len) {
            *dst = cmd;
            self.cmd_len += 1;
        }
    }

    fn flush_retire_ring(&mut self) {
        let now = self.frame_index;
        let mut emitted = [ResidencyCommand::ZEROED; RETIRE_CAP];
        let mut count = 0usize;

        for entry in &mut self.retire_ring {
            if entry.active && now.wrapping_sub(entry.retire_frame) < 0x8000_0000 {
                if let Some(dst) = emitted.get_mut(count) {
                    *dst = ResidencyCommand {
                        asset_id: entry.asset_id,
                        op: ResidencyOp::RetireDispose,
                        target_tier: entry.tier,
                        flags: entry.flags,
                        est_bytes: entry.est_bytes,
                        priority_q16: 0,
                    };
                    count += 1;
                }
                entry.active = false;
            }
        }

        for cmd in emitted.get(..count).unwrap_or(&[]) {
            self.push_cmd(*cmd);
        }
    }

    fn enqueue_retire(&mut self, slot: &ResidencySlot) {
        let retire_frame = self.frame_index.wrapping_add(self.retire_delay_frames);
        // Find empty slot or oldest slot to avoid losing dispose work if ring saturates.
        let mut target_idx: Option<usize> = None;
        for (i, entry) in self.retire_ring.iter().enumerate() {
            if !entry.active {
                target_idx = Some(i);
                break;
            }
        }
        if let Some(idx) = target_idx {
            if let Some(entry) = self.retire_ring.get_mut(idx) {
                *entry = RetireEntry {
                    asset_id: slot.asset_id,
                    est_bytes: slot.est_bytes,
                    retire_frame,
                    flags: slot.flags,
                    tier: slot.tier,
                    active: true,
                };
            }
        } else {
            // Ring saturated: immediately emit RetireDispose so GPU resource isn't leaked.
            self.push_cmd(ResidencyCommand {
                asset_id: slot.asset_id,
                op: ResidencyOp::RetireDispose,
                target_tier: slot.tier,
                flags: slot.flags,
                est_bytes: slot.est_bytes,
                priority_q16: 0,
            });
        }
    }

    fn schedule_uploads(&mut self, trigger_bytes: u64, target_bytes: u64) {
        let cap = self.effective_capacity().min(self.virgin_head);
        while self.in_flight_uploads < self.max_in_flight_uploads && self.cmd_len < CMD_CAP {
            let mut best_idx: Option<usize> = None;
            let mut best_prio: u32 = 0;
            let mut best_is_upgrade = false;

            for idx in 0..cap {
                let Some(&meta) = self.slot_meta.get(idx) else {
                    break;
                };
                if (meta & META_OCCUPIED) == 0 || (meta & META_IN_FLIGHT) != 0 {
                    continue;
                }
                let is_load = (meta & META_PENDING_LOAD) != 0;
                let is_upgrade = (meta & META_PENDING_UPGRADE) != 0;
                if !is_load && !is_upgrade {
                    continue;
                }
                let Some(slot) = self.slots.get(idx) else {
                    continue;
                };
                if (slot.est_bytes as u64) > self.vram_budget_bytes {
                    continue;
                }
                if best_idx.is_none() || slot.priority_q16 > best_prio {
                    best_idx = Some(idx);
                    best_prio = slot.priority_q16;
                    best_is_upgrade = !is_load && is_upgrade;
                }
            }

            let Some(chosen) = best_idx else {
                break;
            };

            let (asset_id, est_bytes, flags, desired_tier) = {
                let Some(slot) = self.slots.get(chosen) else {
                    break;
                };
                let meta = self.slot_meta.get(chosen).copied().unwrap_or(0);
                let dt = (meta & META_DESIRED_TIER_MASK) >> META_DESIRED_TIER_SHIFT;
                (slot.asset_id, slot.est_bytes, slot.flags, dt)
            };

            let needed = est_bytes as u64;
            if self
                .vram_used_bytes
                .saturating_add(self.in_flight_bytes)
                .saturating_add(needed)
                > trigger_bytes
            {
                let room_target = target_bytes.min(self.vram_budget_bytes.saturating_sub(needed));
                self.evict_until(room_target);
            }

            if self
                .vram_used_bytes
                .saturating_add(self.in_flight_bytes)
                .saturating_add(needed)
                > self.vram_budget_bytes
            {
                // Cannot fit right now without exceeding budget; stop admitting more uploads.
                break;
            }

            if let Some(meta) = self.slot_meta.get_mut(chosen) {
                *meta |= META_IN_FLIGHT;
                *meta &= !(META_PENDING_LOAD | META_PENDING_UPGRADE);
            }
            self.in_flight_uploads = self.in_flight_uploads.saturating_add(1);
            self.in_flight_bytes = self.in_flight_bytes.saturating_add(needed);

            self.push_cmd(ResidencyCommand {
                asset_id,
                op: if best_is_upgrade {
                    ResidencyOp::UpgradeLod
                } else {
                    ResidencyOp::Load
                },
                target_tier: desired_tier,
                flags,
                est_bytes,
                priority_q16: best_prio,
            });
        }
    }

    fn evict_until(&mut self, target_bytes: u64) {
        // Reserve ~12.5% of target VRAM for the Cold probation FIFO (S3-FIFO / 2Q-SIEVE! style)
        // so 1-hit scan bursts drain from Cold before touching the Hot working set.
        let cold_target = target_bytes / 8;
        let max_iters = (self.live_count * 4).saturating_add(8);
        let mut iters = 0usize;

        while self.vram_used_bytes > target_bytes && iters < max_iters {
            iters += 1;
            let prefer_cold =
                self.cold_count > 0 && (self.cold_bytes > cold_target || self.hot_count == 0);

            if prefer_cold {
                if self.step_cold_evict() {
                    continue;
                }
                if self.hot_count > 0 && self.step_hot_sieve_evict() {
                    continue;
                }
                break;
            } else if self.hot_count > 0 {
                if self.step_hot_sieve_evict() {
                    continue;
                }
                if self.cold_count > 0 && self.step_cold_evict() {
                    continue;
                }
                break;
            } else if self.cold_count > 0 {
                if !self.step_cold_evict() {
                    break;
                }
            } else {
                break;
            }
        }
    }

    fn step_cold_evict(&mut self) -> bool {
        let mut cursor = self.cold_tail;
        let limit = self.cold_count;
        let mut checked = 0usize;

        while cursor != NONE_U16 && checked < limit {
            checked += 1;
            let idx = cursor as usize;
            let prev_idx = self.prev.get(idx).copied().unwrap_or(NONE_U16);

            let can_touch = self.is_evictable_basic(idx);
            if !can_touch {
                cursor = prev_idx;
                continue;
            }

            let (counter, est_bytes) = self
                .slots
                .get(idx)
                .map(|s| (s.counter, s.est_bytes))
                .unwrap_or((0, 0));

            if counter > 0 && !self.is_oversized_item(est_bytes) {
                // Promote Cold -> Hot.
                self.promote_cold_to_hot(idx);
                cursor = prev_idx;
                continue;
            }

            self.evict_slot(idx, true);
            return true;
        }
        false
    }

    fn step_hot_sieve_evict(&mut self) -> bool {
        if self.hot_count == 0 {
            return false;
        }
        let max_steps = self.hot_count.saturating_mul(3).saturating_add(1);
        let mut steps = 0usize;

        while steps < max_steps && self.hot_count > 0 {
            steps += 1;
            let cur_hand = if self.hot_hand == NONE_U16 {
                self.hot_tail
            } else {
                self.hot_hand
            };
            if cur_hand == NONE_U16 {
                break;
            }

            let idx = cur_hand as usize;
            let next_hand = self.prev.get(idx).copied().unwrap_or(NONE_U16);
            self.hot_hand = if next_hand == NONE_U16 {
                self.hot_tail
            } else {
                next_hand
            };

            if !self.is_evictable_basic(idx) {
                continue;
            }

            let counter = self.slots.get(idx).map(|s| s.counter).unwrap_or(0);
            if counter > 0 {
                if let Some(slot) = self.slots.get_mut(idx) {
                    slot.counter = counter - 1;
                }
                continue;
            }

            self.evict_slot(idx, true);
            return true;
        }
        false
    }

    fn is_evictable_basic(&self, idx: usize) -> bool {
        let Some(slot) = self.slots.get(idx) else {
            return false;
        };
        let meta = self.slot_meta.get(idx).copied().unwrap_or(0);
        if (meta & META_OCCUPIED) == 0 || (meta & META_IN_FLIGHT) != 0 {
            return false;
        }
        if (slot.flags & RESIDENCY_FLAG_PINNED) != 0 {
            return false;
        }
        if slot.resident {
            let age = self.frame_index.saturating_sub(slot.last_touch_frame);
            if age < self.min_residency_frames {
                return false;
            }
        }
        true
    }

    fn promote_cold_to_hot(&mut self, idx: usize) {
        self.unlink_cold(idx);
        let (est_bytes, resident) = self
            .slots
            .get(idx)
            .map(|s| (s.est_bytes, s.resident))
            .unwrap_or((0, false));
        let tau = self.tau_dual(est_bytes);
        if resident {
            self.cold_bytes = self.cold_bytes.saturating_sub(est_bytes as u64);
            self.hot_bytes = self.hot_bytes.saturating_add(est_bytes as u64);
        }
        if let Some(slot) = self.slots.get_mut(idx) {
            slot.in_hot = true;
            slot.counter = tau;
        }
        self.link_hot_head(idx);
    }

    fn evict_slot(&mut self, idx: usize, emit_cmds: bool) {
        let Some(slot) = self.slots.get(idx).copied() else {
            return;
        };
        if slot.in_hot {
            if self.hot_hand == idx as u16 {
                let next_hand = self.prev.get(idx).copied().unwrap_or(NONE_U16);
                self.hot_hand = next_hand;
            }
            self.unlink_hot(idx);
            if slot.resident {
                self.hot_bytes = self.hot_bytes.saturating_sub(slot.est_bytes as u64);
            }
        } else {
            self.unlink_cold(idx);
            if slot.resident {
                self.cold_bytes = self.cold_bytes.saturating_sub(slot.est_bytes as u64);
            }
        }

        self.hash_remove(slot.asset_id);
        self.ghost_push(slot.asset_id);

        if slot.resident {
            self.vram_used_bytes = self.vram_used_bytes.saturating_sub(slot.est_bytes as u64);
            if emit_cmds {
                self.push_cmd(ResidencyCommand {
                    asset_id: slot.asset_id,
                    op: ResidencyOp::Evict,
                    target_tier: slot.tier,
                    flags: slot.flags,
                    est_bytes: slot.est_bytes,
                    priority_q16: 0,
                });
                self.enqueue_retire(&slot);
            }
        }

        let meta = self.slot_meta.get(idx).copied().unwrap_or(0);
        if (meta & META_IN_FLIGHT) != 0 {
            self.in_flight_uploads = self.in_flight_uploads.saturating_sub(1);
            self.in_flight_bytes = self.in_flight_bytes.saturating_sub(slot.est_bytes as u64);
        }

        if let Some(m) = self.slot_meta.get_mut(idx) {
            *m = 0;
        }
        if let Some(s) = self.slots.get_mut(idx) {
            *s = ResidencySlot::EMPTY;
        }
        self.release_slot_to_free_list(idx);
        self.live_count = self.live_count.saturating_sub(1);
        self.total_evictions = self.total_evictions.saturating_add(1);
    }

    fn alloc_slot_evicting_if_full(&mut self) -> Option<usize> {
        if self.free_head == NONE_U16 && self.virgin_head >= self.effective_capacity() {
            // Try cold first, then hot, then forced oldest unpinned fallback.
            if !self.step_cold_evict() && !self.step_hot_sieve_evict() {
                return None;
            }
        }
        if self.free_head != NONE_U16 {
            let idx = self.free_head as usize;
            self.free_head = self.next.get(idx).copied().unwrap_or(NONE_U16);
            if let Some(p) = self.prev.get_mut(idx) {
                *p = NONE_U16;
            }
            if let Some(n) = self.next.get_mut(idx) {
                *n = NONE_U16;
            }
            self.live_count += 1;
            Some(idx)
        } else if self.virgin_head < self.effective_capacity() {
            let idx = self.virgin_head;
            self.virgin_head += 1;
            self.live_count += 1;
            Some(idx)
        } else {
            None
        }
    }

    fn release_slot_to_free_list(&mut self, idx: usize) {
        if let Some(p) = self.prev.get_mut(idx) {
            *p = NONE_U16;
        }
        if let Some(n) = self.next.get_mut(idx) {
            *n = self.free_head;
        }
        self.free_head = idx as u16;
    }

    fn link_cold_head(&mut self, idx: usize) {
        let idx_u16 = idx as u16;
        let old_head = self.cold_head;
        if let Some(p) = self.prev.get_mut(idx) {
            *p = NONE_U16;
        }
        if let Some(n) = self.next.get_mut(idx) {
            *n = old_head;
        }
        if old_head != NONE_U16 {
            if let Some(hp) = self.prev.get_mut(old_head as usize) {
                *hp = idx_u16;
            }
        } else {
            self.cold_tail = idx_u16;
        }
        self.cold_head = idx_u16;
        self.cold_count += 1;
    }

    fn unlink_cold(&mut self, idx: usize) {
        let p = self.prev.get(idx).copied().unwrap_or(NONE_U16);
        let n = self.next.get(idx).copied().unwrap_or(NONE_U16);
        if p != NONE_U16 {
            if let Some(pn) = self.next.get_mut(p as usize) {
                *pn = n;
            }
        } else {
            self.cold_head = n;
        }
        if n != NONE_U16 {
            if let Some(np) = self.prev.get_mut(n as usize) {
                *np = p;
            }
        } else {
            self.cold_tail = p;
        }
        if let Some(sp) = self.prev.get_mut(idx) {
            *sp = NONE_U16;
        }
        if let Some(sn) = self.next.get_mut(idx) {
            *sn = NONE_U16;
        }
        self.cold_count = self.cold_count.saturating_sub(1);
    }

    fn link_hot_head(&mut self, idx: usize) {
        let idx_u16 = idx as u16;
        let old_head = self.hot_head;
        if let Some(p) = self.prev.get_mut(idx) {
            *p = NONE_U16;
        }
        if let Some(n) = self.next.get_mut(idx) {
            *n = old_head;
        }
        if old_head != NONE_U16 {
            if let Some(hp) = self.prev.get_mut(old_head as usize) {
                *hp = idx_u16;
            }
        } else {
            self.hot_tail = idx_u16;
        }
        self.hot_head = idx_u16;
        self.hot_count += 1;
    }

    fn unlink_hot(&mut self, idx: usize) {
        let p = self.prev.get(idx).copied().unwrap_or(NONE_U16);
        let n = self.next.get(idx).copied().unwrap_or(NONE_U16);
        if p != NONE_U16 {
            if let Some(pn) = self.next.get_mut(p as usize) {
                *pn = n;
            }
        } else {
            self.hot_head = n;
        }
        if n != NONE_U16 {
            if let Some(np) = self.prev.get_mut(n as usize) {
                *np = p;
            }
        } else {
            self.hot_tail = p;
        }
        if let Some(sp) = self.prev.get_mut(idx) {
            *sp = NONE_U16;
        }
        if let Some(sn) = self.next.get_mut(idx) {
            *sn = NONE_U16;
        }
        self.hot_count = self.hot_count.saturating_sub(1);
    }

    #[inline]
    fn hash_find(&self, asset_id: u32) -> Option<usize> {
        let start = fib_hash_idx(asset_id);
        for probe in 0..HASH_CAP {
            let pos = (start + probe) & HASH_MASK;
            let val = self.hash_table.get(pos).copied().unwrap_or(0);
            if val == 0 {
                return None;
            }
            let slot_idx = (val - 1) as usize;
            if let Some(slot) = self.slots.get(slot_idx) {
                if slot.asset_id == asset_id {
                    return Some(slot_idx);
                }
            }
        }
        None
    }

    fn hash_insert(&mut self, asset_id: u32, slot_idx: usize) {
        let encoded = (slot_idx + 1) as u16;
        let start = fib_hash_idx(asset_id);
        for probe in 0..HASH_CAP {
            let pos = (start + probe) & HASH_MASK;
            if let Some(cell) = self.hash_table.get_mut(pos) {
                if *cell == 0 {
                    *cell = encoded;
                    return;
                }
            }
        }
    }

    fn hash_remove(&mut self, asset_id: u32) {
        let start = fib_hash_idx(asset_id);
        let mut found_pos: Option<usize> = None;
        for probe in 0..HASH_CAP {
            let pos = (start + probe) & HASH_MASK;
            let val = self.hash_table.get(pos).copied().unwrap_or(0);
            if val == 0 {
                return;
            }
            let slot_idx = (val - 1) as usize;
            if self.slots.get(slot_idx).map(|s| s.asset_id) == Some(asset_id) {
                found_pos = Some(pos);
                break;
            }
        }
        // Backward-shift deletion preserves probe invariants with zero tombstones.
        let Some(mut hole) = found_pos else {
            return;
        };
        let mut scan = (hole + 1) & HASH_MASK;
        for _ in 0..HASH_CAP {
            let val_j = self.hash_table.get(scan).copied().unwrap_or(0);
            if val_j == 0 {
                if let Some(ch) = self.hash_table.get_mut(hole) {
                    *ch = 0;
                }
                return;
            }
            let slot_j = (val_j - 1) as usize;
            let key_j = self.slots.get(slot_j).map(|s| s.asset_id).unwrap_or(0);
            let home = fib_hash_idx(key_j);
            let dist_scan_home = scan.wrapping_sub(home) & HASH_MASK;
            let dist_scan_hole = scan.wrapping_sub(hole) & HASH_MASK;
            if dist_scan_home >= dist_scan_hole {
                if let Some(ch) = self.hash_table.get_mut(hole) {
                    *ch = val_j;
                }
                hole = scan;
            }
            scan = (scan + 1) & HASH_MASK;
        }
    }

    fn ghost_push(&mut self, asset_id: u32) {
        let set = ghost_set_index(asset_id);
        let base = set * GHOST_WAYS;
        // Update in-place if already present in set.
        for w in 0..GHOST_WAYS {
            if let Some(entry) = self.ghosts.get_mut(base + w) {
                if entry.valid && entry.asset_id == asset_id {
                    entry.evict_frame = self.frame_index;
                    return;
                }
            }
        }
        let way = self.ghost_cursors.get(set).copied().unwrap_or(0) as usize % GHOST_WAYS;
        if let Some(entry) = self.ghosts.get_mut(base + way) {
            *entry = GhostEntry {
                asset_id,
                evict_frame: self.frame_index,
                valid: true,
            };
        }
        if let Some(cur) = self.ghost_cursors.get_mut(set) {
            *cur = ((way + 1) % GHOST_WAYS) as u8;
        }
    }

    fn ghost_take(&mut self, asset_id: u32) -> bool {
        let set = ghost_set_index(asset_id);
        let base = set * GHOST_WAYS;
        for w in 0..GHOST_WAYS {
            if let Some(entry) = self.ghosts.get_mut(base + w) {
                if entry.valid && entry.asset_id == asset_id {
                    entry.valid = false;
                    return true;
                }
            }
        }
        false
    }
}

impl<const CAP: usize> Default for ResidencyPlanner2QSieve<CAP> {
    #[inline]
    fn default() -> Self {
        Self::new(256 * 1024 * 1024, false)
    }
}

#[inline]
const fn fib_hash_u32(key: u32) -> u32 {
    // Knuth Fibonacci constant 2^32 / phi ~= 2654435769 = 0x9E37_79B9
    key.wrapping_mul(0x9E37_79B9)
}

#[inline]
const fn fib_hash_idx(key: u32) -> usize {
    (fib_hash_u32(key) >> 21) as usize & HASH_MASK
}

#[inline]
const fn ghost_set_index(key: u32) -> usize {
    ((fib_hash_u32(key) >> 25) as usize) & (GHOST_SETS - 1)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dt_sieve_tau_dual_and_scan_resistance() {
        // Budget = 100 KB, trigger = 90 KB, target = 78 KB.
        let mut planner: ResidencyPlanner2QSieve<128> =
            ResidencyPlanner2QSieve::new(100_000, false);
        planner.set_min_residency_frames(0);

        // Build a working set of 10 hot items (4 KB each = 40 KB) touched twice so they promote to Hot.
        for id in 1..=10u32 {
            planner.touch_resident(id, 4_000, 0, RESIDENCY_FLAG_KTX2_TEX, 100);
            planner.step_frame();
        }
        for id in 1..=10u32 {
            let outcome = planner.touch_resident(id, 4_000, 0, RESIDENCY_FLAG_KTX2_TEX, 100);
            assert!(matches!(outcome, TouchOutcome::Hit { .. }));
        }

        // Now flood with a massive 1-hit scan of 40 distinct items (3 KB each = 120 KB).
        for scan_id in 1000..1040u32 {
            planner.touch_resident(scan_id, 3_000, 1, RESIDENCY_FLAG_KTX2_TEX, 50);
            let _ = planner.step_frame();
        }

        // Verify scan did not push out the 10-item hot set (Cold FIFO absorbs 1-hit scans,
        // and hot items survive via DT-SIEVE!).
        let mut surviving_hot = 0usize;
        for id in 1..=10u32 {
            if planner.contains(id) {
                surviving_hot += 1;
            }
        }
        assert!(
            surviving_hot >= 8,
            "expected scan resistance to preserve hot working set, got {surviving_hot}/10"
        );
        assert!(planner.vram_used_bytes() <= 90_000);
    }

    #[test]
    fn large_single_item_admission_guard_and_ghost_promotion() {
        let mut planner: ResidencyPlanner2QSieve<64> = ResidencyPlanner2QSieve::new(100_000, false);
        planner.set_min_residency_frames(0);

        // Item > budget/4 (30_000 > 25_000) enters Cold and must NOT promote on Cold hit!
        let m1 = planner.touch_resident(77, 30_000, 0, RESIDENCY_FLAG_GLB_MESH, 10);
        assert_eq!(m1, TouchOutcome::Miss { ghost_hit: false });
        let h1 = planner.touch_resident(77, 30_000, 0, RESIDENCY_FLAG_GLB_MESH, 10);
        assert_eq!(
            h1,
            TouchOutcome::Hit {
                in_hot: false,
                resident: true
            }
        );

        // Fill Cold/Hot to trigger eviction of 77 -> pushes 77 into Ghost ring.
        for i in 1..=25u32 {
            planner.touch_resident(i, 4_000, 0, RESIDENCY_FLAG_KTX2_TEX, 50);
            let _ = planner.step_frame();
        }
        assert!(!planner.contains(77));
        assert!(planner.ghost_contains(77));

        // Re-touching 77 while in Ghost admits it straight into Hot!
        let m2 = planner.touch_resident(77, 30_000, 0, RESIDENCY_FLAG_GLB_MESH, 10);
        assert_eq!(m2, TouchOutcome::Miss { ghost_hit: true });
        assert!(planner.get(77).unwrap().in_hot);
    }

    #[test]
    fn watermark_hysteresis_inflight_cap_and_deferred_retire() {
        // Mobile caps max_in_flight_uploads to 1; budget = 10_000, trigger = 9_000, target = 7_800.
        let mut planner: ResidencyPlanner2QSieve<64> = ResidencyPlanner2QSieve::new(10_000, true);
        planner.set_min_residency_frames(30);
        planner.set_retire_delay_frames(3);

        // Queue 3 pending loads (4_000 each).
        planner.touch(1, 4_000, 0, RESIDENCY_FLAG_KTX2_TEX, 300);
        planner.touch(2, 4_000, 0, RESIDENCY_FLAG_KTX2_TEX, 200);
        planner.touch(3, 4_000, 0, RESIDENCY_FLAG_KTX2_TEX, 100);

        // Step 1: only 1 Load admitted due to mobile cap (highest priority asset_id=1).
        let cmds1 = planner.step_frame();
        assert_eq!(cmds1.len(), 1);
        assert_eq!(cmds1[0].op, ResidencyOp::Load);
        assert_eq!(cmds1[0].asset_id, 1);
        assert_eq!(planner.in_flight_uploads(), 1);

        assert!(planner.complete_upload(1, None));
        assert_eq!(planner.in_flight_uploads(), 0);
        assert_eq!(planner.vram_used_bytes(), 4_000);

        // Step 2: admits asset_id=2.
        let cmds2 = planner.step_frame();
        assert_eq!(cmds2.len(), 1);
        assert_eq!(cmds2[0].asset_id, 2);
        assert!(planner.complete_upload(2, None));
        assert_eq!(planner.vram_used_bytes(), 8_000);

        // Step 3: asset_id=3 needs 4_000 -> 8_000 + 4_000 > 10_000, and items 1,2 have age < 30 -> blocked by min_residency!
        let cmds3 = planner.step_frame();
        assert!(cmds3.is_empty());

        // Advance >= 30 frames so items 1 & 2 pass min_residency_frames.
        for _ in 0..32 {
            let _ = planner.step_frame();
        }

        // Now force > 90% watermark via a pinned asset (1_500 bytes -> 9_500 > 9_000).
        planner.touch_resident(9, 1_500, 0, RESIDENCY_FLAG_PINNED, 999);
        assert_eq!(planner.vram_used_bytes(), 9_500);

        let mut saw_evict = false;
        let mut evicted_id = 0;
        for cmd in planner.step_frame() {
            if cmd.op == ResidencyOp::Evict {
                saw_evict = true;
                evicted_id = cmd.asset_id;
                assert_ne!(evicted_id, 9); // pinned must never evict
            }
        }
        assert!(saw_evict);
        assert!(planner.vram_used_bytes() <= 7_800);

        // RetireDispose must NOT fire for 2 more frames (retire_delay = 3).
        for _ in 0..2 {
            for cmd in planner.step_frame() {
                assert_ne!(cmd.op, ResidencyOp::RetireDispose);
            }
        }
        // On 3rd frame after eviction, RetireDispose fires for `evicted_id`!
        let mut retired = false;
        for cmd in planner.step_frame() {
            if cmd.op == ResidencyOp::RetireDispose && cmd.asset_id == evicted_id {
                retired = true;
            }
        }
        assert!(retired);
    }

    #[test]
    fn high_hit_rate_on_zipf_like_working_set() {
        // Budget = 200 KB (target = 156 KB); 32 hot items = 128 KB fits cleanly inside target
        // while 200 rotating cold scan items churn through Cold FIFO.
        let mut planner: ResidencyPlanner2QSieve<512> =
            ResidencyPlanner2QSieve::new(200_000, false);
        planner.set_min_residency_frames(0);

        for step in 0..600u32 {
            let hot_id = (step % 32) + 1;
            planner.touch_resident(hot_id, 4_000, 0, RESIDENCY_FLAG_KTX2_TEX, 100);
            if step % 3 == 0 {
                let cold_id = 10_000 + step;
                planner.touch_resident(cold_id, 2_000, 1, RESIDENCY_FLAG_KTX2_TEX, 10);
            }
            let _ = planner.step_frame();
        }
        // After 32 initial cold misses, hot set should sustain > 90% hit rate (> 500 hits).
        assert!(
            planner.total_hits() > 500,
            "expected > 500 hits, got {}",
            planner.total_hits()
        );
    }

    #[test]
    fn hash_backward_shift_preserves_collisions() {
        let mut planner: ResidencyPlanner2QSieve<256> =
            ResidencyPlanner2QSieve::new(1_000_000, false);
        planner.set_min_residency_frames(0);

        for id in 0..180u32 {
            planner.touch_resident(id, 1_000, 0, 0, 1);
        }
        // Force eviction of half the slots through high watermark pressure.
        planner.set_vram_budget_bytes(100_000);
        let _ = planner.step_frame();

        // Every remaining slot in `slots` must still be discoverable via O(1) hash lookup.
        let mut found = 0usize;
        for id in 0..180u32 {
            if planner.contains(id) {
                assert_eq!(planner.get(id).unwrap().asset_id, id);
                found += 1;
            }
        }
        assert_eq!(found, planner.live_count());
    }

    #[test]
    fn upgrade_lod_and_cancel_upload_lifecycle() {
        let mut planner: ResidencyPlanner2QSieve<64> = ResidencyPlanner2QSieve::new(100_000, false);
        planner.touch(42, 4_000, 2, RESIDENCY_FLAG_CHUNK_LOD, 500);
        let cmds1 = planner.step_frame();
        assert_eq!(cmds1.len(), 1);
        assert_eq!(cmds1[0].op, ResidencyOp::Load);
        assert_eq!(cmds1[0].target_tier, 2);
        assert_eq!(planner.in_flight_uploads(), 1);

        // Cancel recovers in-flight quota cleanly; complete_upload succeeds after re-touch/next step.
        assert!(planner.cancel_upload(42));
        assert_eq!(planner.in_flight_uploads(), 0);
        assert!(!planner.cancel_upload(42));

        // Re-touch at higher LOD (tier 0) after finishing tier 2 load emits UpgradeLod.
        assert!(planner.complete_upload(42, Some(4_000)));
        assert_eq!(planner.vram_used_bytes(), 4_000);
        planner.touch(42, 16_000, 0, RESIDENCY_FLAG_CHUNK_LOD, 900);
        let cmds2 = planner.step_frame();
        assert_eq!(cmds2.len(), 1);
        assert_eq!(cmds2[0].op, ResidencyOp::UpgradeLod);
        assert_eq!(cmds2[0].target_tier, 0);
    }
}
