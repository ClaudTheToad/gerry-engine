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

use bytemuck::{Pod, Zeroable};

pub mod ai;
pub mod audio;
pub mod collision;
pub mod game;
pub mod input;
pub mod nav;
pub mod physics_query;
pub mod polish;
pub mod render;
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

/// Unified Gerry Engine Simulation ABI major version (`v0.3` => `3`).
pub const GERRY_ABI_VERSION_MAJOR: u32 = 3;
/// Unified Gerry Engine Simulation ABI minor version (`v0.3.0` => `0`).
pub const GERRY_ABI_VERSION_MINOR: u32 = 0;
/// Packed unified Gerry Engine ABI version `(major << 16) | minor` (`0x0003_0000`).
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
/// AI/nav debug-draw primitive ring (`DebugDrawBuffer`, version `AI_ABI_VERSION`).
pub const FEATURE_DEBUG_DRAW: u32 = 8;
/// Batched & single-shot physics query buffer (`PhysicsQueryBuffer`, version `GERRY_ABI_VERSION`).
pub const FEATURE_PHYSICS_QUERY: u32 = 9;
/// Topological parent-child transform hierarchy feature (`TransformHierarchy`).
pub const FEATURE_HIERARCHY: u32 = 10;
/// Compacted per-instance entity metadata table (`[u32; RENDER_MAX_INSTANCES]`, version `RENDER_META_ABI_VERSION`).
pub const FEATURE_RENDER_ENTITY_META: u32 = 11;
/// Polish orchestrator, warmup monitor, LOD & residency snapshot (`PolishSnapshot`, version `POLISH_ABI_VERSION`, slot 12 of `SIM_FEATURE_TABLE_MAX_ENTRIES = 16`).
pub const FEATURE_POLISH: u32 = 12;

/// Sub-ABI version for [`FEATURE_RENDER_ENTITY_META`] (`v1.0` => `0x0001_0000`).
pub const RENDER_META_ABI_VERSION: u32 = 0x0001_0000;

/// Maximum number of entries in `gerry-sim`'s static feature table.
pub const SIM_FEATURE_TABLE_MAX_ENTRIES: usize = 16;

/// 16-byte feature discovery descriptor exposed via `sim_feature_table_ptr()`.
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
}

const _: () = assert!(core::mem::size_of::<SimFeatureTableEntry>() == 16);
const _: () = assert!(core::mem::align_of::<SimFeatureTableEntry>() == 16);

impl SimFeatureTableEntry {
    pub const SIZE: usize = 16;
    pub const ALIGN: usize = 16;

    /// Strictly all-zero bit pattern so static feature tables reside in `.bss` (`SHT_NOBITS`).
    #[inline]
    pub const fn zeroed() -> Self {
        Self {
            feature_id: 0,
            version: 0,
            ptr: 0,
            len: 0,
        }
    }
}

impl Default for SimFeatureTableEntry {
    #[inline]
    fn default() -> Self {
        Self::zeroed()
    }
}
