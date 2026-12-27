//! Vertical Slice ("THE VAULT DOOR") State Snapshot Header ABI (`crates/gerry-abi`).
//!
//! Exposed via the feature table (`FEATURE_SLICE`) / `sim_slice_state_ptr()` for zero-GC HUD
//! readback and deterministic replay verification.

use bytemuck::{Pod, Zeroable};

/// Magic identifier `"SLCE"` little-endian (`0x4543_4C53`).
pub const SLICE_STATE_MAGIC: u32 = 0x4543_4C53;

// `SliceStateHeader::phase` progression states.
pub const SLICE_PHASE_TUTORIAL: u32 = 0;
pub const SLICE_PHASE_CORRIDOR: u32 = 1;
pub const SLICE_PHASE_DOOR_BREACH: u32 = 2;
pub const SLICE_PHASE_WAVE1_CURTAIN: u32 = 3;
pub const SLICE_PHASE_WAVE2_RUSH: u32 = 4;
pub const SLICE_PHASE_BOSS_WARDEN: u32 = 5;
pub const SLICE_PHASE_WIN: u32 = 6;
pub const SLICE_PHASE_LOSE: u32 = 7;

// `SliceStateHeader::flags` bitmasks.
pub const SLICE_FLAG_DOOR_OPEN: u32 = 1 << 0;
pub const SLICE_FLAG_DOOR_OPENING: u32 = 1 << 1;
pub const SLICE_FLAG_PLAYER_INVULN: u32 = 1 << 2;
pub const SLICE_FLAG_BOSS_VULNERABLE: u32 = 1 << 3;
pub const SLICE_FLAG_BOSS_ENRAGED: u32 = 1 << 4;

/// Exact 64-byte (`align(64)`) Vertical Slice game-state snapshot header.
#[repr(C, align(64))]
#[derive(Clone, Copy, Debug, PartialEq, Pod, Zeroable)]
pub struct SliceStateHeader {
    /// Offset `0..4`: Must equal `SLICE_STATE_MAGIC` (`0x4543_4C53`).
    pub magic: u32,
    /// Offset `4..8`: Fixed 60 Hz simulation tick index.
    pub tick: u32,
    /// Offset `8..12`: Current encounter phase (`SLICE_PHASE_*`).
    pub phase: u32,
    /// Offset `12..16`: Current player health points.
    pub hp: f32,
    /// Offset `16..20`: Maximum player health points.
    pub hp_max: f32,
    /// Offset `20..24`: Cumulative run score.
    pub score: u32,
    /// Offset `24..28`: Total enemy kills.
    pub kills: u32,
    /// Offset `28..32`: Simultaneously live enemy bullets (`0..=10_000`).
    pub bullets_alive: u32,
    /// Offset `32..36`: Current wave index.
    pub wave: u32,
    /// Offset `36..40`: Current Warden boss health points.
    pub boss_hp: f32,
    /// Offset `40..44`: Maximum Warden boss health points.
    pub boss_hp_max: f32,
    /// Offset `44..48`: Remaining Pulse cooldown in seconds.
    pub pulse_cd_s: f32,
    /// Offset `48..52`: Remaining Dash cooldown in seconds.
    pub dash_cd_s: f32,
    /// Offset `52..56`: Normalized door breach/slide progress `[0.0..=1.0]`.
    pub door_progress: f32,
    /// Offset `56..60`: `SLICE_FLAG_*` bitmask.
    pub flags: u32,
    /// Offset `60..64`: Live enemy count (husks + turrets + boss).
    pub enemies_alive: u32,
}

const _: () = assert!(core::mem::size_of::<SliceStateHeader>() == 64);
const _: () = assert!(core::mem::align_of::<SliceStateHeader>() == 64);

impl SliceStateHeader {
    pub const SIZE: usize = 64;
    pub const ALIGN: usize = 64;

    /// Strictly all-zero bit pattern so static slice headers reside in `.bss` (`SHT_NOBITS`).
    #[inline]
    pub const fn zeroed() -> Self {
        Self {
            magic: 0,
            tick: 0,
            phase: 0,
            hp: 0.0,
            hp_max: 0.0,
            score: 0,
            kills: 0,
            bullets_alive: 0,
            wave: 0,
            boss_hp: 0.0,
            boss_hp_max: 0.0,
            pulse_cd_s: 0.0,
            dash_cd_s: 0.0,
            door_progress: 0.0,
            flags: 0,
            enemies_alive: 0,
        }
    }
}

impl Default for SliceStateHeader {
    #[inline]
    fn default() -> Self {
        Self::zeroed()
    }
}
