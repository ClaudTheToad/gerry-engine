//! `Gerry_polish` Optimization, Warmup, Streaming & Adaptive Governor ABI (`crates/gerry-abi`).
//!
//! Additive v3 ABI contracts exposed via [`crate::FEATURE_POLISH`] (`slot 12` of
//! `SimFeatureTableEntry`) without altering `GERRY_ABI_VERSION` (`0x0003_0000`).
//!
//! Every struct is strictly `#![no_std]`, `#[repr(C)]`, `Pod + Zeroable`, and all-zero
//! `zeroed()` constructible so static tables reside in `.bss` (`SHT_NOBITS`) with zero
//! `.data` bloat and zero implicit padding.

use bytemuck::{Pod, Zeroable};

/// Sub-ABI version for [`crate::FEATURE_POLISH`] (`v1.0` => `0x0001_0000`).
pub const POLISH_ABI_VERSION: u32 = 0x0001_0000;

/// Magic identifier `"POLI"` (`0x504F_4C49`) stored at `PolishSnapshot::magic`.
pub const POLISH_MAGIC: u32 = 0x504F_4C49;

/// Magic identifier `"PCMD"` (`0x5043_4D44`) stored at `PolishCmdRingHeader::magic`.
pub const POLISH_CMD_RING_MAGIC: u32 = 0x5043_4D44;

/// Maximum queued residency commands per `polish_cmd_ring_ptr` flush (`128 * 16 B = 2,048 B`).
pub const POLISH_MAX_RESIDENCY_CMDS: usize = 128;

/// Frame window length for `P50 / P95 / P99 / max` telemetry aggregation (`256` frames).
pub const POLISH_MAX_TELEMETRY_FRAMES: usize = 256;

/// Maximum per-bucket LOD/SSE specifications (`256`).
pub const POLISH_MAX_BUCKET_SPECS: usize = 256;

/// Q8.8 fixed-point unit scale (`256` == `1.0`).
pub const POLISH_Q8_ONE: u16 = 256;

// `PolishSnapshot::flags` bitmasks.
pub const POLISH_SNAPSHOT_FLAG_ENABLED: u32 = 1 << 0;
pub const POLISH_SNAPSHOT_FLAG_DETERMINISTIC_LOCK: u32 = 1 << 1;
pub const POLISH_SNAPSHOT_FLAG_LOCK_CULL: u32 = 1 << 2;
pub const POLISH_SNAPSHOT_FLAG_CURTAIN_DROPPED: u32 = 1 << 3;

// `PolishSnapshot::boot_phase` progression states (`0..=6`).
pub const POLISH_BOOT_PHASE_IDLE: u32 = 0;
pub const POLISH_BOOT_PHASE_BOOTSTRAP: u32 = 1;
pub const POLISH_BOOT_PHASE_WASM_DEVICE: u32 = 2;
pub const POLISH_BOOT_PHASE_SCENE_DECODE: u32 = 3;
pub const POLISH_BOOT_PHASE_PRE_INSTANTIATE: u32 = 4;
pub const POLISH_BOOT_PHASE_PIPELINE_WARMUP: u32 = 5;
pub const POLISH_BOOT_PHASE_READY: u32 = 6;

// 5-stage pipeline compile monitor indices (`polish_record_compile_stage`).
pub const POLISH_COMPILE_STAGE_CANVAS_2D: u32 = 0;
pub const POLISH_COMPILE_STAGE_MESH_LOAD: u32 = 1;
pub const POLISH_COMPILE_STAGE_SURFACE_ADD: u32 = 2;
pub const POLISH_COMPILE_STAGE_RUNTIME_DRAW_MISS: u32 = 3;
pub const POLISH_COMPILE_STAGE_ASYNC_SPEC: u32 = 4;

// `PolishSnapshot::bound_classification` bottleneck classifier values.
pub const POLISH_BOUND_BALANCED: u8 = 0;
pub const POLISH_BOUND_GPU: u8 = 1;
pub const POLISH_BOUND_CPU: u8 = 2;

// `PolishResidencyCmd::op` planner action opcodes.
pub const POLISH_RESIDENCY_OP_NONE: u8 = 0;
pub const POLISH_RESIDENCY_OP_LOAD: u8 = 1;
pub const POLISH_RESIDENCY_OP_UPGRADE_LOD: u8 = 2;
pub const POLISH_RESIDENCY_OP_DOWNGRADE_LOD: u8 = 3;
pub const POLISH_RESIDENCY_OP_EVICT: u8 = 4;
pub const POLISH_RESIDENCY_OP_RETIRE_DISPOSE: u8 = 5;

// `PolishResidencyCmd::flags` bitmasks (`u16`).
pub const POLISH_RESIDENCY_FLAG_PINNED: u16 = 1 << 0;
pub const POLISH_RESIDENCY_FLAG_CHUNK_LOD: u16 = 1 << 1;
pub const POLISH_RESIDENCY_FLAG_KTX2_TEX: u16 = 1 << 2;
pub const POLISH_RESIDENCY_FLAG_GLB_MESH: u16 = 1 << 3;

// `PolishGovernorCfgPayload::mode` & `flags` constants (`GAME_OP_POLISH_SET_GOVERNOR_CFG`).
pub const POLISH_GOVERNOR_MODE_OFF: u8 = 0;
pub const POLISH_GOVERNOR_MODE_AUTO_MOBILE_ONLY: u8 = 1;
pub const POLISH_GOVERNOR_MODE_AUTO_ALL: u8 = 2;
pub const POLISH_GOVERNOR_CFG_FLAG_DETERMINISTIC_LOCK: u8 = 1 << 0;

// `PolishCullPolicyPayload::policy_flags` bitmasks (`GAME_OP_POLISH_SET_CULL_POLICY`).
pub const POLISH_CULL_POLICY_FLAG_SUBPIXEL: u32 = 1 << 0;
pub const POLISH_CULL_POLICY_FLAG_PER_ENTITY_LOD: u32 = 1 << 1;
pub const POLISH_CULL_POLICY_FLAG_FORCE_EVAL: u32 = 1 << 2;

/// Exact 512-byte (`align(64)`) zero-copy `.bss` telemetry, governor & LOD snapshot exposed via
/// [`crate::FEATURE_POLISH`].
#[repr(C, align(64))]
#[derive(Clone, Copy, Debug, PartialEq, Eq, Pod, Zeroable)]
pub struct PolishSnapshot {
    /// Offset `0..4`: Must equal `POLISH_MAGIC` (`0x504F_4C49`).
    pub magic: u32,
    /// Offset `4..8`: Must equal `POLISH_ABI_VERSION` (`0x0001_0000`).
    pub version: u32,
    /// Offset `8..12`: `POLISH_SNAPSHOT_FLAG_*` bitmask.
    pub flags: u32,
    /// Offset `12..16`: Current boot progression phase (`POLISH_BOOT_PHASE_*`).
    pub boot_phase: u32,
    /// Offset `16..20`: Normalized boot progress in basis points (`0..=10_000`).
    pub boot_progress_bps: u32,
    /// Offset `20..24`: Pipeline compilations recorded during 2D canvas warmup.
    pub compile_canvas_2d: u32,
    /// Offset `24..28`: Pipeline compilations recorded during mesh decode/load.
    pub compile_mesh_load: u32,
    /// Offset `28..32`: Pipeline compilations recorded when adding surfaces/cohorts.
    pub compile_surface_add: u32,
    /// Offset `32..36`: Runtime draw-time shader misses (`0` invariant post-curtain).
    pub compile_draw_miss: u32,
    /// Offset `36..40`: Asynchronous specialized pipeline compilations.
    pub compile_async_spec: u32,
    /// Offset `40..44`: Rolling 256-frame P50 frame duration in microseconds.
    pub frame_p50_us: u32,
    /// Offset `44..48`: Rolling 256-frame P95 frame duration in microseconds.
    pub frame_p95_us: u32,
    /// Offset `48..52`: Rolling 256-frame P99 frame duration in microseconds.
    pub frame_p99_us: u32,
    /// Offset `52..56`: Rolling 256-frame max frame duration in microseconds.
    pub frame_max_us: u32,
    /// Offset `56..60`: Rolling 256-frame P95 GPU pass duration in microseconds (`0` if unsupported).
    pub gpu_p95_us: u32,
    /// Offset `60..64`: Post-curtain hitch count (`frame_us > 2 * target_us`).
    pub hitch_count: u32,
    /// Offset `64..66`: Governor render resolution scale in Q8.8 (`[171..=256]`, `256 = 1.0`).
    pub render_scale_q8: u16,
    /// Offset `66..68`: Governor LOD bias multiplier in Q8.8 (`[192..=384]`, `256 = 1.0`).
    pub lod_bias_q8: u16,
    /// Offset `68..70`: Governor VFX budget multiplier in Q8.8 (`[64..=256]`, `256 = 1.0`).
    pub vfx_budget_q8: u16,
    /// Offset `70..71`: Diagnostic governor quality tier (`0=Ultra..3=Performance`).
    pub governor_tier: u8,
    /// Offset `71..72`: Bottleneck classifier (`POLISH_BOUND_*`).
    pub bound_classification: u8,
    /// Offset `72..76`: Tracked GPU residency usage in KiB.
    pub vram_used_kib: u32,
    /// Offset `76..80`: Active GPU residency budget in KiB.
    pub vram_budget_kib: u32,
    /// Offset `80..84`: Cumulative residency evictions issued by `2Q-SIEVE!`.
    pub residency_evictions: u32,
    /// Offset `84..88`: Currently active in-flight host upload requests.
    pub residency_in_flight: u32,
    /// Offset `88..92`: Instances culled this frame via sub-pixel diameter / max-distance checks.
    pub subpixel_culled_count: u32,
    /// Offset `92..96`: Instance LOD tier transitions recorded this frame.
    pub lod_transitions_frame: u32,
    /// Offset `96..100`: Pending `PolishResidencyCmd` records in the residency command ring.
    pub pending_cmd_count: u32,
    /// Offset `100..104`: P95 simulation tick duration in microseconds over rolling telemetry window.
    pub sim_p95_us: u32,
    /// Offset `104..108`: P95 CPU render-encode duration in microseconds over rolling telemetry window.
    pub encode_p95_us: u32,
    /// Offset `108..112`: Cumulative post-rebuild shader/PSO stall miss counter reported by warmup monitor.
    pub post_rebuild_miss_count: u32,
    /// Offset `112..256`: Reserved tail words (`36 * 4 = 144 B`, must be `0`, zero implicit padding).
    pub _reserved_tail: [u32; 36],
    /// Offset `256..512`: Cache-aligned per-bucket active LOD tier (`0..=2` or `255` = inactive/culled).
    pub bucket_lod_tier: [u8; POLISH_MAX_BUCKET_SPECS],
}

const _: () = assert!(core::mem::size_of::<PolishSnapshot>() == 512);
const _: () = assert!(core::mem::align_of::<PolishSnapshot>() == 64);
const _: () = assert!(core::mem::offset_of!(PolishSnapshot, magic) == 0);
const _: () = assert!(core::mem::offset_of!(PolishSnapshot, compile_canvas_2d) == 20);
const _: () = assert!(core::mem::offset_of!(PolishSnapshot, frame_p50_us) == 40);
const _: () = assert!(core::mem::offset_of!(PolishSnapshot, hitch_count) == 60);
const _: () = assert!(core::mem::offset_of!(PolishSnapshot, render_scale_q8) == 64);
const _: () = assert!(core::mem::offset_of!(PolishSnapshot, lod_bias_q8) == 66);
const _: () = assert!(core::mem::offset_of!(PolishSnapshot, vfx_budget_q8) == 68);
const _: () = assert!(core::mem::offset_of!(PolishSnapshot, governor_tier) == 70);
const _: () = assert!(core::mem::offset_of!(PolishSnapshot, bound_classification) == 71);
const _: () = assert!(core::mem::offset_of!(PolishSnapshot, vram_used_kib) == 72);
const _: () = assert!(core::mem::offset_of!(PolishSnapshot, pending_cmd_count) == 96);
const _: () = assert!(core::mem::offset_of!(PolishSnapshot, sim_p95_us) == 100);
const _: () = assert!(core::mem::offset_of!(PolishSnapshot, encode_p95_us) == 104);
const _: () = assert!(core::mem::offset_of!(PolishSnapshot, post_rebuild_miss_count) == 108);
const _: () = assert!(core::mem::offset_of!(PolishSnapshot, _reserved_tail) == 112);
const _: () = assert!(core::mem::offset_of!(PolishSnapshot, bucket_lod_tier) == 256);
const _: () = assert!(
    16 * core::mem::size_of::<u32>()
        + 3 * core::mem::size_of::<u16>()
        + 2 * core::mem::size_of::<u8>()
        + 10 * core::mem::size_of::<u32>()
        + core::mem::size_of::<[u32; 36]>()
        + core::mem::size_of::<[u8; POLISH_MAX_BUCKET_SPECS]>()
        == core::mem::size_of::<PolishSnapshot>()
);

impl PolishSnapshot {
    pub const SIZE: usize = 512;
    pub const ALIGN: usize = 64;

    /// Strictly all-zero bit pattern so static `.bss` instances incur `0 B` in `.data`.
    #[inline]
    pub const fn zeroed() -> Self {
        Self {
            magic: 0,
            version: 0,
            flags: 0,
            boot_phase: 0,
            boot_progress_bps: 0,
            compile_canvas_2d: 0,
            compile_mesh_load: 0,
            compile_surface_add: 0,
            compile_draw_miss: 0,
            compile_async_spec: 0,
            frame_p50_us: 0,
            frame_p95_us: 0,
            frame_p99_us: 0,
            frame_max_us: 0,
            gpu_p95_us: 0,
            hitch_count: 0,
            render_scale_q8: 0,
            lod_bias_q8: 0,
            vfx_budget_q8: 0,
            governor_tier: 0,
            bound_classification: 0,
            vram_used_kib: 0,
            vram_budget_kib: 0,
            residency_evictions: 0,
            residency_in_flight: 0,
            subpixel_culled_count: 0,
            lod_transitions_frame: 0,
            pending_cmd_count: 0,
            sim_p95_us: 0,
            encode_p95_us: 0,
            post_rebuild_miss_count: 0,
            _reserved_tail: [0; 36],
            bucket_lod_tier: [0; POLISH_MAX_BUCKET_SPECS],
        }
    }

    /// Initialized runtime snapshot with `POLISH_MAGIC`, `POLISH_ABI_VERSION`, and Q8 scales = `1.0` (`256`).
    #[inline]
    pub const fn initial() -> Self {
        Self {
            magic: POLISH_MAGIC,
            version: POLISH_ABI_VERSION,
            flags: 0,
            boot_phase: POLISH_BOOT_PHASE_IDLE,
            boot_progress_bps: 0,
            compile_canvas_2d: 0,
            compile_mesh_load: 0,
            compile_surface_add: 0,
            compile_draw_miss: 0,
            compile_async_spec: 0,
            frame_p50_us: 0,
            frame_p95_us: 0,
            frame_p99_us: 0,
            frame_max_us: 0,
            gpu_p95_us: 0,
            hitch_count: 0,
            render_scale_q8: POLISH_Q8_ONE,
            lod_bias_q8: POLISH_Q8_ONE,
            vfx_budget_q8: POLISH_Q8_ONE,
            governor_tier: 0,
            bound_classification: POLISH_BOUND_BALANCED,
            vram_used_kib: 0,
            vram_budget_kib: 0,
            residency_evictions: 0,
            residency_in_flight: 0,
            subpixel_culled_count: 0,
            lod_transitions_frame: 0,
            pending_cmd_count: 0,
            sim_p95_us: 0,
            encode_p95_us: 0,
            post_rebuild_miss_count: 0,
            _reserved_tail: [0; 36],
            bucket_lod_tier: [0; POLISH_MAX_BUCKET_SPECS],
        }
    }
}

impl Default for PolishSnapshot {
    #[inline]
    fn default() -> Self {
        Self::zeroed()
    }
}

/// Exact 16-byte (`align(16)`) residency/streaming command emitted into `polish_cmd_ring_ptr`.
#[repr(C, align(16))]
#[derive(Clone, Copy, Debug, PartialEq, Eq, Pod, Zeroable)]
pub struct PolishResidencyCmd {
    /// Offset `0..4`: Generational handle or host asset registry ID.
    pub asset_id: u32,
    /// Offset `4..5`: Action opcode (`POLISH_RESIDENCY_OP_*`).
    pub op: u8,
    /// Offset `5..6`: Target LOD or mip tier (`0..=2`).
    pub target_tier: u8,
    /// Offset `6..8`: `POLISH_RESIDENCY_FLAG_*` bitmask.
    pub flags: u16,
    /// Offset `8..12`: Estimated GPU residency footprint in bytes.
    pub est_bytes: u32,
    /// Offset `12..16`: Monotonic Q16.16 streaming priority score.
    pub priority_q16: u32,
}

const _: () = assert!(core::mem::size_of::<PolishResidencyCmd>() == 16);
const _: () = assert!(core::mem::align_of::<PolishResidencyCmd>() == 16);
const _: () = assert!(core::mem::offset_of!(PolishResidencyCmd, asset_id) == 0);
const _: () = assert!(core::mem::offset_of!(PolishResidencyCmd, op) == 4);
const _: () = assert!(core::mem::offset_of!(PolishResidencyCmd, target_tier) == 5);
const _: () = assert!(core::mem::offset_of!(PolishResidencyCmd, flags) == 6);
const _: () = assert!(core::mem::offset_of!(PolishResidencyCmd, est_bytes) == 8);
const _: () = assert!(core::mem::offset_of!(PolishResidencyCmd, priority_q16) == 12);
const _: () = assert!(
    core::mem::size_of::<u32>()
        + core::mem::size_of::<u8>()
        + core::mem::size_of::<u8>()
        + core::mem::size_of::<u16>()
        + core::mem::size_of::<u32>()
        + core::mem::size_of::<u32>()
        == core::mem::size_of::<PolishResidencyCmd>()
);

impl PolishResidencyCmd {
    pub const SIZE: usize = 16;
    pub const ALIGN: usize = 16;

    /// Strictly all-zero bit pattern so static command rings reside in `.bss`.
    #[inline]
    pub const fn zeroed() -> Self {
        Self {
            asset_id: 0,
            op: POLISH_RESIDENCY_OP_NONE,
            target_tier: 0,
            flags: 0,
            est_bytes: 0,
            priority_q16: 0,
        }
    }
}

impl Default for PolishResidencyCmd {
    #[inline]
    fn default() -> Self {
        Self::zeroed()
    }
}

/// Exact 16-byte (`align(16)`) header preceding `[PolishResidencyCmd; POLISH_MAX_RESIDENCY_CMDS]`
/// at `polish_cmd_ring_ptr`.
#[repr(C, align(16))]
#[derive(Clone, Copy, Debug, PartialEq, Eq, Pod, Zeroable)]
pub struct PolishCmdRingHeader {
    /// Offset `0..4`: Must equal `POLISH_CMD_RING_MAGIC` (`0x5043_4D44`).
    pub magic: u32,
    /// Offset `4..8`: Must equal `POLISH_ABI_VERSION` (`0x0001_0000`).
    pub version: u32,
    /// Offset `8..12`: Ring slot capacity (`POLISH_MAX_RESIDENCY_CMDS = 128`).
    pub capacity: u32,
    /// Offset `12..16`: Valid command count currently populated (`<= capacity`).
    pub count: u32,
}

const _: () = assert!(core::mem::size_of::<PolishCmdRingHeader>() == 16);
const _: () = assert!(core::mem::align_of::<PolishCmdRingHeader>() == 16);
const _: () = assert!(core::mem::offset_of!(PolishCmdRingHeader, magic) == 0);
const _: () = assert!(core::mem::offset_of!(PolishCmdRingHeader, version) == 4);
const _: () = assert!(core::mem::offset_of!(PolishCmdRingHeader, capacity) == 8);
const _: () = assert!(core::mem::offset_of!(PolishCmdRingHeader, count) == 12);

impl PolishCmdRingHeader {
    pub const SIZE: usize = 16;
    pub const ALIGN: usize = 16;

    /// Strictly all-zero bit pattern for `.bss` storage.
    #[inline]
    pub const fn zeroed() -> Self {
        Self {
            magic: 0,
            version: 0,
            capacity: 0,
            count: 0,
        }
    }

    /// Valid initial header with `POLISH_CMD_RING_MAGIC`, `POLISH_ABI_VERSION`, and capacity `128`.
    #[inline]
    pub const fn initial() -> Self {
        Self {
            magic: POLISH_CMD_RING_MAGIC,
            version: POLISH_ABI_VERSION,
            capacity: POLISH_MAX_RESIDENCY_CMDS as u32,
            count: 0,
        }
    }
}

impl Default for PolishCmdRingHeader {
    #[inline]
    fn default() -> Self {
        Self::zeroed()
    }
}

/// Complete `2,064`-byte (`16 B` header + `128 * 16 B` slots) `.bss`-compatible residency command ring.
#[repr(C, align(16))]
#[derive(Clone, Copy, Debug, PartialEq, Eq, Pod, Zeroable)]
pub struct PolishCmdRingBuffer {
    /// Bytes `0..16`: Ring metadata header.
    pub header: PolishCmdRingHeader,
    /// Bytes `16..2064`: Up to `128` 16-byte residency commands.
    pub cmds: [PolishResidencyCmd; POLISH_MAX_RESIDENCY_CMDS],
}

const _: () = assert!(core::mem::size_of::<PolishCmdRingBuffer>() == 2_064);
const _: () = assert!(core::mem::align_of::<PolishCmdRingBuffer>() == 16);
const _: () = assert!(core::mem::offset_of!(PolishCmdRingBuffer, header) == 0);
const _: () = assert!(core::mem::offset_of!(PolishCmdRingBuffer, cmds) == 16);

impl PolishCmdRingBuffer {
    pub const SIZE: usize = 2_064;
    pub const ALIGN: usize = 16;

    #[inline]
    pub const fn zeroed() -> Self {
        Self {
            header: PolishCmdRingHeader::zeroed(),
            cmds: [PolishResidencyCmd::zeroed(); POLISH_MAX_RESIDENCY_CMDS],
        }
    }
}

impl Default for PolishCmdRingBuffer {
    #[inline]
    fn default() -> Self {
        Self::zeroed()
    }
}

/// Exact 24-byte (`align(4)`) per-bucket SSE LOD & sub-pixel culling specification.
///
/// Fits directly inside `GameCommandPayload::polish_lod` (`24 B` at `GameCommand` bytes `8..32`)
/// for `GAME_OP_POLISH_SET_BUCKET_LOD_SPEC` (`target` = base bucket `0..=255`, `aux16` = optional
/// hysteresis bps `2000 = 20%`).
#[repr(C)]
#[derive(Clone, Copy, Debug, PartialEq, Pod, Zeroable)]
pub struct PolishBucketLodSpec {
    /// Offset `0..4`: World-space bounding sphere radius in meters (`0.0` => fallback).
    pub bound_radius: f32,
    /// Offset `4..8`: `MeshoptSimplifier` bounding scale (`0.0` => sphere projection fallback).
    pub simplify_scale: f32,
    /// Offset `8..12`: Normalized geometric simplification error for LOD1 (`0.0` => fallback).
    pub lod1_error: f32,
    /// Offset `12..16`: Normalized geometric simplification error for LOD2 (`0.0` => fallback).
    pub lod2_error: f32,
    /// Offset `16..20`: Minimum projected screen diameter in px before sub-pixel culling (`0.0` => default).
    pub subpixel_min_px: f32,
    /// Offset `20..24`: Maximum draw distance in meters (`0.0` => unlimited).
    pub max_distance: f32,
}

const _: () = assert!(core::mem::size_of::<PolishBucketLodSpec>() == 24);
const _: () = assert!(core::mem::align_of::<PolishBucketLodSpec>() == 4);
const _: () = assert!(core::mem::offset_of!(PolishBucketLodSpec, bound_radius) == 0);
const _: () = assert!(core::mem::offset_of!(PolishBucketLodSpec, simplify_scale) == 4);
const _: () = assert!(core::mem::offset_of!(PolishBucketLodSpec, lod1_error) == 8);
const _: () = assert!(core::mem::offset_of!(PolishBucketLodSpec, lod2_error) == 12);
const _: () = assert!(core::mem::offset_of!(PolishBucketLodSpec, subpixel_min_px) == 16);
const _: () = assert!(core::mem::offset_of!(PolishBucketLodSpec, max_distance) == 20);

impl PolishBucketLodSpec {
    pub const SIZE: usize = 24;
    pub const ALIGN: usize = 4;

    #[inline]
    pub const fn zeroed() -> Self {
        Self {
            bound_radius: 0.0,
            simplify_scale: 0.0,
            lod1_error: 0.0,
            lod2_error: 0.0,
            subpixel_min_px: 0.0,
            max_distance: 0.0,
        }
    }
}

impl Default for PolishBucketLodSpec {
    #[inline]
    fn default() -> Self {
        Self::zeroed()
    }
}

/// Exact 24-byte (`align(4)`) adaptive governor configuration payload for
/// `GAME_OP_POLISH_SET_GOVERNOR_CFG` (`GameCommandPayload::polish_gov`).
#[repr(C)]
#[derive(Clone, Copy, Debug, PartialEq, Eq, Pod, Zeroable)]
pub struct PolishGovernorCfgPayload {
    /// Offset `0..1`: Governor mode (`POLISH_GOVERNOR_MODE_*`).
    pub mode: u8,
    /// Offset `1..2`: `POLISH_GOVERNOR_CFG_FLAG_*` bitmask.
    pub flags: u8,
    /// Offset `2..4`: Minimum Q8.8 render scale floor (e.g. `171` ~= `0.668`, `0` = default).
    pub render_scale_min_q8: u16,
    /// Offset `4..8`: Target frame duration in microseconds (e.g. `16_667`, `0` = default).
    pub target_frame_us: u32,
    /// Offset `8..10`: Consecutive `P95 > 115%` frames before stepping down (`0` = default `45`).
    pub downgrade_frames: u16,
    /// Offset `10..12`: Consecutive `P95 < 80%` frames before stepping up (`0` = default `180`).
    pub upgrade_frames: u16,
    /// Offset `12..14`: Cooldown frames between transitions (`0` = default `90`).
    pub cooldown_frames: u16,
    /// Offset `14..16`: Minimum Q8.8 LOD bias (`0` = default `192` = `0.75`).
    pub lod_bias_min_q8: u16,
    /// Offset `16..18`: Maximum Q8.8 LOD bias (`0` = default `384` = `1.50`).
    pub lod_bias_max_q8: u16,
    /// Offset `18..20`: Minimum Q8.8 VFX budget scale (`0` = default `64` = `0.25`).
    pub vfx_budget_min_q8: u16,
    /// Offset `20..24`: Active residency VRAM budget in KiB (`0` = keep current).
    pub vram_budget_kib: u32,
}

const _: () = assert!(core::mem::size_of::<PolishGovernorCfgPayload>() == 24);
const _: () = assert!(core::mem::align_of::<PolishGovernorCfgPayload>() == 4);
const _: () = assert!(core::mem::offset_of!(PolishGovernorCfgPayload, mode) == 0);
const _: () = assert!(core::mem::offset_of!(PolishGovernorCfgPayload, flags) == 1);
const _: () = assert!(core::mem::offset_of!(PolishGovernorCfgPayload, render_scale_min_q8) == 2);
const _: () = assert!(core::mem::offset_of!(PolishGovernorCfgPayload, target_frame_us) == 4);
const _: () = assert!(core::mem::offset_of!(PolishGovernorCfgPayload, downgrade_frames) == 8);
const _: () = assert!(core::mem::offset_of!(PolishGovernorCfgPayload, upgrade_frames) == 10);
const _: () = assert!(core::mem::offset_of!(PolishGovernorCfgPayload, cooldown_frames) == 12);
const _: () = assert!(core::mem::offset_of!(PolishGovernorCfgPayload, lod_bias_min_q8) == 14);
const _: () = assert!(core::mem::offset_of!(PolishGovernorCfgPayload, lod_bias_max_q8) == 16);
const _: () = assert!(core::mem::offset_of!(PolishGovernorCfgPayload, vfx_budget_min_q8) == 18);
const _: () = assert!(core::mem::offset_of!(PolishGovernorCfgPayload, vram_budget_kib) == 20);

impl PolishGovernorCfgPayload {
    pub const SIZE: usize = 24;
    pub const ALIGN: usize = 4;

    #[inline]
    pub const fn zeroed() -> Self {
        Self {
            mode: POLISH_GOVERNOR_MODE_OFF,
            flags: 0,
            render_scale_min_q8: 0,
            target_frame_us: 0,
            downgrade_frames: 0,
            upgrade_frames: 0,
            cooldown_frames: 0,
            lod_bias_min_q8: 0,
            lod_bias_max_q8: 0,
            vfx_budget_min_q8: 0,
            vram_budget_kib: 0,
        }
    }
}

impl Default for PolishGovernorCfgPayload {
    #[inline]
    fn default() -> Self {
        Self::zeroed()
    }
}

/// Exact 24-byte (`align(4)`) culling & LOD policy payload for
/// `GAME_OP_POLISH_SET_CULL_POLICY` (`GameCommandPayload::polish_cull`).
#[repr(C)]
#[derive(Clone, Copy, Debug, PartialEq, Pod, Zeroable)]
pub struct PolishCullPolicyPayload {
    /// Offset `0..4`: Effective viewport height in physical pixels (`0.0` => keep current).
    pub viewport_height_px: f32,
    /// Offset `4..8`: Vertical camera `tan(fov_y / 2)` (`0.0` => keep current).
    pub tan_half_fov_y: f32,
    /// Offset `8..12`: Global fallback minimum sub-pixel diameter in px (`0.0` => default `1.5`).
    pub subpixel_min_px: f32,
    /// Offset `12..16`: Global hysteresis band ratio (`0.0` => default `0.20`).
    pub hysteresis_ratio: f32,
    /// Offset `16..20`: `POLISH_CULL_POLICY_FLAG_*` bitmask.
    pub policy_flags: u32,
    /// Offset `20..24`: Minimum dwell frames / phase-stride period (`0` => default `16`).
    pub min_dwell_frames: u32,
}

const _: () = assert!(core::mem::size_of::<PolishCullPolicyPayload>() == 24);
const _: () = assert!(core::mem::align_of::<PolishCullPolicyPayload>() == 4);
const _: () = assert!(core::mem::offset_of!(PolishCullPolicyPayload, viewport_height_px) == 0);
const _: () = assert!(core::mem::offset_of!(PolishCullPolicyPayload, tan_half_fov_y) == 4);
const _: () = assert!(core::mem::offset_of!(PolishCullPolicyPayload, subpixel_min_px) == 8);
const _: () = assert!(core::mem::offset_of!(PolishCullPolicyPayload, hysteresis_ratio) == 12);
const _: () = assert!(core::mem::offset_of!(PolishCullPolicyPayload, policy_flags) == 16);
const _: () = assert!(core::mem::offset_of!(PolishCullPolicyPayload, min_dwell_frames) == 20);

impl PolishCullPolicyPayload {
    pub const SIZE: usize = 24;
    pub const ALIGN: usize = 4;

    #[inline]
    pub const fn zeroed() -> Self {
        Self {
            viewport_height_px: 0.0,
            tan_half_fov_y: 0.0,
            subpixel_min_px: 0.0,
            hysteresis_ratio: 0.0,
            policy_flags: 0,
            min_dwell_frames: 0,
        }
    }
}

impl Default for PolishCullPolicyPayload {
    #[inline]
    fn default() -> Self {
        Self::zeroed()
    }
}
