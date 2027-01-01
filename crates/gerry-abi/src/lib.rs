//! `#![no_std]` Cross-Layer Binary ABI Contracts for Gerry Engine.
//!
//! Every structure in this crate is `#[repr(C)]` with explicit cache-line or SIMD
//! alignment, verified at compile time and unit-test time via `size_of`, `align_of`,
//! and `core::mem::offset_of!`. `crates/xtask` reads these exact definitions to
//! emit `packages/abi/src/index.ts` and `packages/audio-host/src/abi.generated.ts`
//! with zero byte drift between Rust and TypeScript.

#![cfg_attr(not(test), no_std)]

#[cfg(not(target_endian = "little"))]
compile_error!("Gerry Engine ABI requires little-endian memory layout");

pub use bytemuck;
use bytemuck::{Pod, Zeroable};

#[deny(clippy::undocumented_unsafe_blocks)]
pub mod ai;
pub mod audio;
#[deny(clippy::undocumented_unsafe_blocks)]
pub mod collision;
#[deny(clippy::undocumented_unsafe_blocks)]
pub mod game;
#[deny(clippy::undocumented_unsafe_blocks)]
pub mod input;
#[deny(clippy::undocumented_unsafe_blocks)]
pub mod nav;
#[deny(clippy::undocumented_unsafe_blocks)]
pub mod physics_query;
#[deny(clippy::undocumented_unsafe_blocks)]
pub mod polish;
#[deny(clippy::undocumented_unsafe_blocks)]
pub mod render;
#[deny(clippy::undocumented_unsafe_blocks)]
pub mod slice_state;

pub use ai::*;
pub use audio::*;
pub use collision::*;
pub use game::*;
pub use input::*;
pub use nav::*;
pub use physics_query::*;
pub use polish::*;
pub use render::*;
pub use slice_state::*;

/// Unified Gerry Engine Simulation ABI major version (`v4.0` => `4`).
pub const GERRY_ABI_VERSION_MAJOR: u32 = 4;
/// Unified Gerry Engine Simulation ABI minor version (`v4.0` => `0`).
pub const GERRY_ABI_VERSION_MINOR: u32 = 0;
/// Packed unified Gerry Engine ABI version `(major << 16) | minor` (`0x0004_0000`).
pub const GERRY_ABI_VERSION: u32 = (GERRY_ABI_VERSION_MAJOR << 16) | GERRY_ABI_VERSION_MINOR;

// Feature table IDs exposed by `sim_feature_table_ptr()` / `sim_feature_table_len()`.
pub const FEATURE_GAME: u32 = 1;
pub const FEATURE_COLLISION: u32 = 2;
pub const FEATURE_ANIM: u32 = 3;
pub const FEATURE_NAV: u32 = 4;
pub const FEATURE_SLICE: u32 = 5;
pub const FEATURE_HERO: u32 = 6;
/// AI director descriptor (`AiInfo`, version `AI_ABI_VERSION`).
pub const FEATURE_AI: u32 = 7;
/// AI/nav/physics/acoustics debug-draw primitive ring (`DebugDrawBuffer`, version `AI_ABI_VERSION`).
pub const FEATURE_DEBUG_DRAW: u32 = 8;
/// Batched & single-shot physics query buffer (`PhysicsQueryBuffer`, version `GERRY_ABI_VERSION`).
pub const FEATURE_PHYSICS_QUERY: u32 = 9;
/// Topological parent-child transform hierarchy metadata (`HierarchyInfo`, version `HIERARCHY_ABI_VERSION`).
pub const FEATURE_HIERARCHY: u32 = 10;
/// Compacted per-instance entity metadata table (`[u32; RENDER_MAX_INSTANCES]`, version `RENDER_META_ABI_VERSION`).
pub const FEATURE_RENDER_ENTITY_META: u32 = 11;
/// Polish orchestrator, warmup monitor, LOD & residency snapshot (`PolishSnapshot`, version `POLISH_ABI_VERSION`).
pub const FEATURE_POLISH: u32 = 12;
/// Pre-init and runtime simulation diagnostics (`SimDiagnostics`, version `SIM_DIAGNOSTICS_ABI_VERSION`).
pub const FEATURE_DIAGNOSTICS: u32 = 13;
/// AI decision/transition flight ring (`[AiFlightRecord; AI_FLIGHT_RING_CAP]`, version `AI_ABI_VERSION`).
pub const FEATURE_AI_FLIGHT: u32 = 14;
/// Polish GPU residency command ring (`PolishCmdRingBuffer`, version `POLISH_ABI_VERSION`).
pub const FEATURE_POLISH_CMD_RING: u32 = 15;

/// Sub-ABI version for [`FEATURE_RENDER_ENTITY_META`] (`v1.0` => `0x0001_0000`).
pub const RENDER_META_ABI_VERSION: u32 = 0x0001_0000;
/// Sub-ABI version for [`FEATURE_HIERARCHY`] (`v1.0` => `0x0001_0000`).
pub const HIERARCHY_ABI_VERSION: u32 = 0x0001_0000;
/// Sub-ABI version for [`FEATURE_DIAGNOSTICS`] (`v1.0` => `0x0001_0000`).
pub const SIM_DIAGNOSTICS_ABI_VERSION: u32 = 0x0001_0000;

/// Magic word for [`HierarchyInfo`] (`"HIE1"` little-endian).
pub const HIERARCHY_INFO_MAGIC: u32 = u32::from_le_bytes(*b"HIE1");
/// Magic word for [`SimDiagnostics`] (`"GDIA"` little-endian).
pub const SIM_DIAGNOSTICS_MAGIC: u32 = u32::from_le_bytes(*b"GDIA");

// Status / error codes returned by `sim_init_configured()` and stored in `SimDiagnostics::last_status_code`.
pub const SIM_STATUS_OK: u32 = 0;
pub const SIM_ERR_BAD_MAGIC: u32 = 1;
pub const SIM_ERR_ABI_VERSION: u32 = 2;
pub const SIM_ERR_STRUCT_BYTES: u32 = 3;
pub const SIM_ERR_LAYOUT_HASH: u32 = 4;
pub const SIM_ERR_INVALID_CAPACITY: u32 = 5;
pub const SIM_ERR_OOM: u32 = 6;
pub const SIM_ERR_INVALID_PTR: u32 = 7;

// `SimDiagnostics::oom_subsystem_mask` bitflags.
pub const SIM_OOM_NAV: u32 = 1 << 0;
pub const SIM_OOM_AI: u32 = 1 << 1;
pub const SIM_OOM_POLISH: u32 = 1 << 2;
pub const SIM_OOM_HIERARCHY: u32 = 1 << 3;
pub const SIM_OOM_DEBUG_DRAW: u32 = 1 << 4;
pub const SIM_OOM_SLICE: u32 = 1 << 5;

// Build capability flags exposed via `sim_build_caps()` and `SimDiagnostics::build_caps`.
pub const SIM_CAP_SIMD128: u32 = 1 << 0;
pub const SIM_CAP_RELAXED_SIMD: u32 = 1 << 1;
pub const SIM_CAP_DETERMINISTIC: u32 = 1 << 2;
pub const SIM_CAP_SLICE: u32 = 1 << 3;
pub const SIM_CAP_WASM32: u32 = 1 << 4;
pub const SIM_CAP_POLISH: u32 = 1 << 5;
pub const SIM_CAP_AUDIO_OCCLUSION: u32 = 1 << 6;

// `SimFeatureTableEntry::flags` bitmasks.
pub const SIM_FEATURE_FLAG_ACTIVE: u32 = 1 << 0;
pub const SIM_FEATURE_FLAG_ON_DEMAND: u32 = 1 << 1;
pub const SIM_FEATURE_FLAG_READ_ONLY: u32 = 1 << 2;

/// Maximum number of entries in `gerry-sim`'s static feature table (`16..31` free for expansion).
pub const SIM_FEATURE_TABLE_MAX_ENTRIES: usize = 32;

/// 32-byte (`align(16)`) feature discovery descriptor exposed via `sim_feature_table_ptr()`.
#[repr(C, align(16))]
#[derive(Clone, Copy, Debug, PartialEq, Eq, Pod, Zeroable)]
pub struct SimFeatureTableEntry {
    /// Offset `0..4`: Feature domain ID (`FEATURE_*`).
    pub feature_id: u32,
    /// Offset `4..8`: Feature-local version word (e.g., `(major << 16) | minor`).
    pub version: u32,
    /// Offset `8..12`: Byte offset in Wasm linear memory (`0` when inactive).
    pub ptr: u32,
    /// Offset `12..16`: Byte length (or descriptor count per feature contract).
    pub len: u32,
    /// Offset `16..20`: `SIM_FEATURE_FLAG_*` bitmask.
    pub flags: u32,
    /// Offset `20..24`: Element stride in bytes (`0` if single header struct).
    pub stride: u32,
    /// Offset `24..28`: Maximum element capacity (`1` if single header struct).
    pub capacity: u32,
    /// Offset `28..32`: Reserved padding (must be `0`).
    pub _reserved: u32,
}

const _: () = assert!(core::mem::size_of::<SimFeatureTableEntry>() == 32);
const _: () = assert!(core::mem::align_of::<SimFeatureTableEntry>() == 16);

impl SimFeatureTableEntry {
    pub const SIZE: usize = 32;
    pub const ALIGN: usize = 16;

    /// Strictly all-zero bit pattern so static feature tables reside in `.bss` (`SHT_NOBITS`).
    #[inline]
    pub const fn zeroed() -> Self {
        Self {
            feature_id: 0,
            version: 0,
            ptr: 0,
            len: 0,
            flags: 0,
            stride: 0,
            capacity: 0,
            _reserved: 0,
        }
    }
}

impl Default for SimFeatureTableEntry {
    #[inline]
    fn default() -> Self {
        Self::zeroed()
    }
}

/// 64-byte (`align(64)`) `#[repr(C)]` transform hierarchy telemetry descriptor exposed via [`FEATURE_HIERARCHY`].
#[repr(C, align(64))]
#[derive(Clone, Copy, Debug, PartialEq, Eq, Pod, Zeroable)]
pub struct HierarchyInfo {
    /// Offset `0..4`: Must equal `HIERARCHY_INFO_MAGIC` (`"HIE1"` LE).
    pub magic: u32,
    /// Offset `4..8`: Must equal `HIERARCHY_ABI_VERSION`.
    pub version: u32,
    /// Offset `8..12`: Active status bitflags.
    pub flags: u32,
    /// Offset `12..16`: Maximum supported hierarchy entity count (`WORLD_MAX_ENTITIES`).
    pub max_entities: u32,
    /// Offset `16..20`: Number of live entities currently attached to a parent.
    pub attached_count: u32,
    /// Offset `20..24`: Deepest observed topological depth in the hierarchy DAG.
    pub max_depth: u32,
    /// Offset `24..28`: Cumulative parent-assignment calls rejected due to cycle creation.
    pub cycle_rejects: u32,
    /// Offset `28..32`: Cumulative orphan detaches cleaned up during despawns.
    pub orphan_cleanups: u32,
    /// Offset `32..36`: Duration of the last world-transform propagation pass in Q24.8 microseconds.
    pub last_propagate_us_q8: u32,
    /// Offset `36..64`: Reserved padding words (must be `0`).
    pub _reserved: [u32; 7],
}

const _: () = assert!(core::mem::size_of::<HierarchyInfo>() == 64);
const _: () = assert!(core::mem::align_of::<HierarchyInfo>() == 64);

impl HierarchyInfo {
    pub const SIZE: usize = 64;
    pub const ALIGN: usize = 64;

    /// Strictly all-zero bit pattern so static descriptors reside in `.bss`.
    #[inline]
    pub const fn zeroed() -> Self {
        Self {
            magic: 0,
            version: 0,
            flags: 0,
            max_entities: 0,
            attached_count: 0,
            max_depth: 0,
            cycle_rejects: 0,
            orphan_cleanups: 0,
            last_propagate_us_q8: 0,
            _reserved: [0; 7],
        }
    }

    #[inline]
    pub const fn initial(max_entities: u32) -> Self {
        Self {
            magic: HIERARCHY_INFO_MAGIC,
            version: HIERARCHY_ABI_VERSION,
            flags: 1,
            max_entities,
            attached_count: 0,
            max_depth: 0,
            cycle_rejects: 0,
            orphan_cleanups: 0,
            last_propagate_us_q8: 0,
            _reserved: [0; 7],
        }
    }
}

impl Default for HierarchyInfo {
    #[inline]
    fn default() -> Self {
        Self::zeroed()
    }
}

/// 64-byte (`align(64)`) pre-init & runtime handshake diagnostic descriptor (`FEATURE_DIAGNOSTICS`).
#[repr(C, align(64))]
#[derive(Clone, Copy, Debug, PartialEq, Eq, Pod, Zeroable)]
pub struct SimDiagnostics {
    /// Offset `0..4`: Must equal `SIM_DIAGNOSTICS_MAGIC` (`"GDIA"` LE).
    pub magic: u32,
    /// Offset `4..8`: Compiled `GERRY_ABI_VERSION`.
    pub abi_version: u32,
    /// Offset `8..12`: Last initialization or FFI status code (`SIM_STATUS_OK` or `SIM_ERR_*`).
    pub last_status_code: u32,
    /// Offset `12..16`: Bitmask of subsystems that encountered allocation failures (`SIM_OOM_*`).
    pub oom_subsystem_mask: u32,
    /// Offset `16..20`: Current live Rust heap allocation bytes (`<= heap_limit_bytes`).
    pub heap_used_bytes: u32,
    /// Offset `20..24`: Configured heap reservation limit in bytes.
    pub heap_limit_bytes: u32,
    /// Offset `24..28`: Cumulative dropped commands across ingress buffers.
    pub dropped_commands: u32,
    /// Offset `28..32`: Cumulative invalid raw-pointer or FFI ABI calls rejected at boundary.
    pub invalid_ffi_calls: u32,
    /// Offset `32..36`: Compiled target capability mask (`SIM_CAP_*`).
    pub build_caps: u32,
    /// Offset `36..40`: Low 32 bits of compile-time `GERRY_ABI_LAYOUT_HASH`.
    pub layout_hash_lo: u32,
    /// Offset `40..44`: High 32 bits of compile-time `GERRY_ABI_LAYOUT_HASH`.
    pub layout_hash_hi: u32,
    /// Offset `44..64`: Reserved padding words (must be `0`).
    pub _reserved: [u32; 5],
}

const _: () = assert!(core::mem::size_of::<SimDiagnostics>() == 64);
const _: () = assert!(core::mem::align_of::<SimDiagnostics>() == 64);

impl SimDiagnostics {
    pub const SIZE: usize = 64;
    pub const ALIGN: usize = 64;

    /// Strictly all-zero bit pattern so static diagnostics reside in `.bss`.
    #[inline]
    pub const fn zeroed() -> Self {
        Self {
            magic: 0,
            abi_version: 0,
            last_status_code: 0,
            oom_subsystem_mask: 0,
            heap_used_bytes: 0,
            heap_limit_bytes: 0,
            dropped_commands: 0,
            invalid_ffi_calls: 0,
            build_caps: 0,
            layout_hash_lo: 0,
            layout_hash_hi: 0,
            _reserved: [0; 5],
        }
    }
}

impl Default for SimDiagnostics {
    #[inline]
    fn default() -> Self {
        Self::zeroed()
    }
}

const FNV1A_64_OFFSET_BASIS: u64 = 0xcbf2_9ce4_8422_2325;
const FNV1A_64_PRIME: u64 = 0x0000_0100_0000_01b3;

#[inline]
const fn fnv1a_u64(mut hash: u64, val: u64) -> u64 {
    let mut i = 0;
    while i < 8 {
        hash ^= (val >> (i * 8)) & 0xFF;
        hash = hash.wrapping_mul(FNV1A_64_PRIME);
        i += 1;
    }
    hash
}

#[inline]
const fn hash_layout<T>(hash: u64) -> u64 {
    let hash = fnv1a_u64(hash, core::mem::size_of::<T>() as u64);
    fnv1a_u64(hash, core::mem::align_of::<T>() as u64)
}

const fn compute_abi_layout_hash() -> u64 {
    use core::mem::offset_of;
    let mut h = FNV1A_64_OFFSET_BASIS;
    h = fnv1a_u64(h, GERRY_ABI_VERSION as u64);

    // Core feature table, hierarchy & diagnostics
    h = hash_layout::<SimFeatureTableEntry>(h);
    h = fnv1a_u64(h, offset_of!(SimFeatureTableEntry, feature_id) as u64);
    h = fnv1a_u64(h, offset_of!(SimFeatureTableEntry, version) as u64);
    h = fnv1a_u64(h, offset_of!(SimFeatureTableEntry, ptr) as u64);
    h = fnv1a_u64(h, offset_of!(SimFeatureTableEntry, len) as u64);
    h = fnv1a_u64(h, offset_of!(SimFeatureTableEntry, flags) as u64);
    h = fnv1a_u64(h, offset_of!(SimFeatureTableEntry, stride) as u64);
    h = fnv1a_u64(h, offset_of!(SimFeatureTableEntry, capacity) as u64);

    h = hash_layout::<HierarchyInfo>(h);
    h = fnv1a_u64(h, offset_of!(HierarchyInfo, magic) as u64);
    h = fnv1a_u64(h, offset_of!(HierarchyInfo, attached_count) as u64);
    h = fnv1a_u64(h, offset_of!(HierarchyInfo, cycle_rejects) as u64);
    h = fnv1a_u64(h, offset_of!(HierarchyInfo, last_propagate_us_q8) as u64);

    h = hash_layout::<SimDiagnostics>(h);
    h = fnv1a_u64(h, offset_of!(SimDiagnostics, magic) as u64);
    h = fnv1a_u64(h, offset_of!(SimDiagnostics, abi_version) as u64);
    h = fnv1a_u64(h, offset_of!(SimDiagnostics, last_status_code) as u64);
    h = fnv1a_u64(h, offset_of!(SimDiagnostics, oom_subsystem_mask) as u64);
    h = fnv1a_u64(h, offset_of!(SimDiagnostics, invalid_ffi_calls) as u64);
    h = fnv1a_u64(h, offset_of!(SimDiagnostics, build_caps) as u64);
    h = fnv1a_u64(h, offset_of!(SimDiagnostics, layout_hash_lo) as u64);

    // Game & WorldConfig & BuildTables
    h = hash_layout::<WorldConfig>(h);
    h = fnv1a_u64(h, offset_of!(WorldConfig, magic) as u64);
    h = fnv1a_u64(h, offset_of!(WorldConfig, abi_version) as u64);
    h = fnv1a_u64(h, offset_of!(WorldConfig, struct_bytes) as u64);
    h = fnv1a_u64(h, offset_of!(WorldConfig, layout_hash_lo) as u64);
    h = fnv1a_u64(h, offset_of!(WorldConfig, mode) as u64);
    h = fnv1a_u64(h, offset_of!(WorldConfig, fixed_tick_hz) as u64);
    h = fnv1a_u64(h, offset_of!(WorldConfig, debug_draw_mask) as u64);
    h = fnv1a_u64(h, offset_of!(WorldConfig, gravity) as u64);
    h = fnv1a_u64(h, offset_of!(WorldConfig, ai_budget) as u64);
    h = fnv1a_u64(h, offset_of!(WorldConfig, polish_vram_budget_kib) as u64);
    h = fnv1a_u64(h, offset_of!(WorldConfig, nav_cell_size_q8) as u64);
    h = fnv1a_u64(h, offset_of!(WorldConfig, difficulty) as u64);

    h = hash_layout::<DynamicShapeSpec>(h);
    h = hash_layout::<CohortArchetype>(h);
    h = fnv1a_u64(h, offset_of!(CohortArchetype, mesh_id) as u64);
    h = fnv1a_u64(h, offset_of!(CohortArchetype, ai_word) as u64);
    h = fnv1a_u64(h, offset_of!(CohortArchetype, bound_radius) as u64);
    h = hash_layout::<WorldBuildTables>(h);
    h = fnv1a_u64(h, offset_of!(WorldBuildTables, shapes) as u64);
    h = fnv1a_u64(h, offset_of!(WorldBuildTables, cohorts) as u64);
    h = hash_layout::<GameCommand>(h);
    h = hash_layout::<GameCommandBufferHeader>(h);
    h = hash_layout::<GameCommandBuffer>(h);
    h = hash_layout::<GameEvent>(h);
    h = hash_layout::<GameEventBufferHeader>(h);
    h = hash_layout::<GameEventBuffer>(h);
    h = hash_layout::<GameUiStateBuffer>(h);
    h = hash_layout::<InputFrameState>(h);
    h = hash_layout::<SliceStateHeader>(h);

    // Nav
    h = hash_layout::<NavInfo>(h);
    h = fnv1a_u64(h, offset_of!(NavInfo, magic) as u64);
    h = fnv1a_u64(h, offset_of!(NavInfo, flags) as u64);
    h = fnv1a_u64(h, offset_of!(NavInfo, tile_size) as u64);
    h = hash_layout::<NavStats>(h);
    h = fnv1a_u64(h, offset_of!(NavStats, cells_expanded) as u64);
    h = fnv1a_u64(h, offset_of!(NavStats, ring_overflow_dropped) as u64);
    h = fnv1a_u64(h, offset_of!(NavStats, tiled_portal_solves) as u64);
    h = fnv1a_u64(h, offset_of!(NavStats, island_count) as u64);
    h = fnv1a_u64(h, offset_of!(NavStats, last_avoid_us_q8) as u64);

    // Render
    h = hash_layout::<RenderFrameHeader>(h);
    h = fnv1a_u64(h, offset_of!(RenderFrameHeader, magic) as u64);
    h = fnv1a_u64(h, offset_of!(RenderFrameHeader, abi_version) as u64);
    h = fnv1a_u64(h, offset_of!(RenderFrameHeader, frame_epoch) as u64);
    h = fnv1a_u64(
        h,
        offset_of!(RenderFrameHeader, instance_byte_offset) as u64,
    );
    h = fnv1a_u64(
        h,
        offset_of!(RenderFrameHeader, camera_origin_and_far) as u64,
    );
    h = fnv1a_u64(h, offset_of!(RenderFrameHeader, camera_rot_quat) as u64);
    h = fnv1a_u64(h, offset_of!(RenderFrameHeader, state_hash_lo) as u64);
    h = fnv1a_u64(h, offset_of!(RenderFrameHeader, physics_awake_count) as u64);

    h = hash_layout::<RenderBucketDescriptor>(h);
    h = fnv1a_u64(h, offset_of!(RenderBucketDescriptor, bucket_id) as u64);
    h = fnv1a_u64(h, offset_of!(RenderBucketDescriptor, lod_tier) as u64);
    h = fnv1a_u64(h, offset_of!(RenderBucketDescriptor, first_instance) as u64);
    h = fnv1a_u64(
        h,
        offset_of!(RenderBucketDescriptor, mesh_and_material) as u64,
    );
    h = hash_layout::<RenderInstanceRecord>(h);
    h = hash_layout::<StaticBoxColliderDesc>(h);
    h = hash_layout::<RenderAnimHeader>(h);
    h = hash_layout::<RenderAnimRecord>(h);
    h = hash_layout::<RenderHeroRecord>(h);
    h = hash_layout::<RenderHeroTable>(h);

    // Physics Queries & Collision
    h = hash_layout::<PhysicsQueryRequest>(h);
    h = fnv1a_u64(h, offset_of!(PhysicsQueryRequest, origin) as u64);
    h = fnv1a_u64(h, offset_of!(PhysicsQueryRequest, dir) as u64);
    h = fnv1a_u64(h, offset_of!(PhysicsQueryRequest, shape_extents) as u64);
    h = fnv1a_u64(h, offset_of!(PhysicsQueryRequest, quat_snorm16) as u64);
    h = hash_layout::<PhysicsQueryHit>(h);
    h = fnv1a_u64(h, offset_of!(PhysicsQueryHit, point) as u64);
    h = fnv1a_u64(h, offset_of!(PhysicsQueryHit, normal) as u64);
    h = fnv1a_u64(h, offset_of!(PhysicsQueryHit, triangle_idx) as u64);
    h = fnv1a_u64(h, offset_of!(PhysicsQueryHit, collider_groups) as u64);
    h = hash_layout::<PhysicsQueryHeader>(h);
    h = hash_layout::<PhysicsQueryBuffer>(h);
    h = hash_layout::<GcolHeader>(h);
    h = hash_layout::<GcolSectionEntry>(h);
    h = hash_layout::<GcolMaterial>(h);
    h = hash_layout::<GcolShape>(h);
    h = hash_layout::<GcolBox>(h);
    h = hash_layout::<SceneInfo>(h);

    // Polish
    h = hash_layout::<PolishSnapshot>(h);
    h = fnv1a_u64(h, offset_of!(PolishSnapshot, sim_p95_us) as u64);
    h = fnv1a_u64(h, offset_of!(PolishSnapshot, encode_p95_us) as u64);
    h = fnv1a_u64(
        h,
        offset_of!(PolishSnapshot, post_rebuild_miss_count) as u64,
    );
    h = fnv1a_u64(h, offset_of!(PolishSnapshot, bucket_lod_tier) as u64);
    h = hash_layout::<PolishResidencyCmd>(h);
    h = hash_layout::<PolishCmdRingHeader>(h);
    h = hash_layout::<PolishCmdRingBuffer>(h);

    // AI & DebugDraw
    h = hash_layout::<AiBudgetConfig>(h);
    h = hash_layout::<AiStats>(h);
    h = hash_layout::<AiInfo>(h);
    h = hash_layout::<AiFlightRecord>(h);
    h = hash_layout::<DebugDrawPrimitive>(h);
    h = hash_layout::<DebugDrawBufferHeader>(h);
    h = hash_layout::<DebugDrawBuffer>(h);

    h
}

/// Compile-time FNV-1a-64 structural layout hash across all core simulation ABI contracts.
pub const GERRY_ABI_LAYOUT_HASH: u64 = compute_abi_layout_hash();
/// Low 32 bits of [`GERRY_ABI_LAYOUT_HASH`].
pub const GERRY_ABI_LAYOUT_HASH_LO: u32 = GERRY_ABI_LAYOUT_HASH as u32;
/// High 32 bits of [`GERRY_ABI_LAYOUT_HASH`].
pub const GERRY_ABI_LAYOUT_HASH_HI: u32 = (GERRY_ABI_LAYOUT_HASH >> 32) as u32;
