//! 56 MiB Static Sample Slab, `CommitAsset` Registry, $O(1)$ 2-Slot Cached PCM/IMA-ADPCM Fetch &
//! Built-In Procedural Multi-Layer Ciné-Réel SFX Bank (`assets.rs`).
//!
//! Zero heap allocation, zero `memory.grow()`. All resident SFX and 4-stream circular staging
//! buffers reside inside `SampleSlab` (`56 MiB = 58,720,256 B`, 64-byte aligned in `.bss`).

#[cfg(feature = "procedural-bank")]
use crate::math::{clamp_f32, fast_cos, fast_exp, fast_sin, XorShift32};
use crate::simd::sanitize_scalar;
#[cfg(feature = "procedural-bank")]
use core::f32::consts::{PI, TAU};
use gerry_abi::{
    AudioAssetCommitPayload, AUDIO_FMT_IMA_ADPCM, AUDIO_FMT_PCM_F32, AUDIO_FMT_PCM_I16,
};

/// Static sample slab capacity inside Audio Wasm linear memory:
/// - Default (`full`): `56.0 MiB` (`58,720,256 B`) inside `64.0 MiB` Wasm memory.
/// - `slab-mib-16` (`lite`): `16.0 MiB` (`16,777,216 B`) for mobile memory budgets.
#[cfg(not(feature = "slab-mib-16"))]
pub const DSP_SLAB_CAPACITY_BYTES: usize = 56 * 1024 * 1024;
#[cfg(feature = "slab-mib-16")]
pub const DSP_SLAB_CAPACITY_BYTES: usize = 16 * 1024 * 1024;

/// Maximum registered audio assets (`0..7` built-in procedural SFX, `8..511` runtime `CommitAsset`).
pub const MAX_AUDIO_ASSETS: usize = 512;

/// Number of protected built-in procedural assets (`0..=7`) reserved at the base of `SampleSlab`.
pub const BUILTIN_ASSET_COUNT: u32 = 8;

/// Number of PCM frames encoded per 36-byte IMA-ADPCM channel block:
/// 1 header `pred_i16` (frame 0) + 63 4-bit nibbles (frames `1..=63`) + 1 padding nibble (`0`).
pub const IMA_ADPCM_BLOCK_FRAMES: usize = 64;
pub const IMA_ADPCM_BLOCK_BYTES: usize = 36;

/// Built-in procedural SFX asset IDs populated deterministically during `dsp_init(sample_rate)`.
pub const ASSET_SFX_RIFLE_SHOT: u32 = 0;
pub const ASSET_SFX_RICOCHET_IMPACT: u32 = 1;
pub const ASSET_SFX_FOOTSTEP_CONCRETE: u32 = 2;
pub const ASSET_SFX_EXPLOSION: u32 = 3;
pub const ASSET_SFX_CRITICAL_PING: u32 = 4;
pub const ASSET_VO_SYNTH_DIALOGUE: u32 = 5;
pub const ASSET_MUSIC_COMBAT_STEM: u32 = 6;
pub const ASSET_AMB_DECORRELATED_WIND: u32 = 7;

#[repr(C, align(64))]
pub struct SampleSlab(pub [u8; DSP_SLAB_CAPACITY_BYTES]);

/// Validated asset descriptor stored inside `AssetRegistry`.
///
/// Fields are `pub(crate)` so external code cannot forge out-of-bounds offsets or zero-length
/// descriptors that bypass `AssetRegistry::commit_asset()` validation.
#[derive(Copy, Clone)]
pub struct AssetEntry {
    pub(crate) slab_byte_offset: u32,
    pub(crate) sample_frames: u32,
    pub(crate) loop_start_frame: u32,
    pub(crate) loop_end_frame: u32,
    pub(crate) sample_rate_hz: u32,
    pub(crate) commit_gen: u32,
    pub(crate) channels: u8,
    pub(crate) format: u8,
    pub(crate) stream_slot: u8,
    pub(crate) ready: bool,
}

impl AssetEntry {
    /// Strictly all-zero `.bss` constructor.
    #[inline]
    pub const fn zeroed() -> Self {
        Self {
            slab_byte_offset: 0,
            sample_frames: 0,
            loop_start_frame: 0,
            loop_end_frame: 0,
            sample_rate_hz: 0,
            commit_gen: 0,
            channels: 0,
            format: 0,
            stream_slot: 0,
            ready: false,
        }
    }

    #[inline]
    pub const fn empty() -> Self {
        Self {
            slab_byte_offset: 0,
            sample_frames: 0,
            loop_start_frame: 0,
            loop_end_frame: 0,
            sample_rate_hz: 48_000,
            commit_gen: 0,
            channels: 1,
            format: AUDIO_FMT_PCM_F32,
            stream_slot: 0xFF,
            ready: false,
        }
    }

    #[inline]
    pub const fn is_ready(&self) -> bool {
        self.ready
    }

    #[inline]
    pub const fn sample_frames(&self) -> u32 {
        self.sample_frames
    }

    #[inline]
    pub const fn sample_rate_hz(&self) -> u32 {
        self.sample_rate_hz
    }

    #[inline]
    pub const fn channels(&self) -> u8 {
        self.channels
    }
}

pub struct AssetRegistry {
    pub entries: [AssetEntry; MAX_AUDIO_ASSETS],
    pub user_slab_offset: u32,
    next_commit_gen: u32,
}

impl AssetRegistry {
    /// Strictly all-zero `.bss` constructor.
    #[inline]
    pub const fn zeroed() -> Self {
        Self {
            entries: [AssetEntry::zeroed(); MAX_AUDIO_ASSETS],
            user_slab_offset: 0,
            next_commit_gen: 0,
        }
    }

    #[inline]
    pub fn reset(&mut self) {
        self.entries.fill(AssetEntry::empty());
        self.user_slab_offset = 0;
        self.next_commit_gen = 1;
    }

    /// Validates and commits an uploaded PCM/IMA-ADPCM asset (`opcode = 7 CommitAsset`).
    ///
    /// Rejects built-in procedural asset IDs (`0..=7`), slab offsets below `user_slab_offset`,
    /// unaligned offsets, and out-of-bounds descriptors so untrusted packets can never corrupt
    /// built-in SFX or read outside `SampleSlab`.
    pub fn commit_asset(&mut self, asset_id: u32, meta: AudioAssetCommitPayload) -> bool {
        let idx = asset_id as usize;
        if asset_id < BUILTIN_ASSET_COUNT || idx >= MAX_AUDIO_ASSETS || meta.sample_frames == 0 {
            return false;
        }
        if meta.slab_byte_offset < self.user_slab_offset {
            return false;
        }
        let channels = (meta.encoding_and_channels & 0x0F) as u8;
        if channels != 1 && channels != 2 {
            return false;
        }
        let format = ((meta.encoding_and_channels >> 4) & 0x0F) as u8;
        let stream_slot = ((meta.encoding_and_channels >> 8) & 0xFF) as u8;

        let required_bytes: u64 = match format {
            AUDIO_FMT_PCM_F32 => (meta.sample_frames as u64) * (channels as u64) * 4,
            AUDIO_FMT_PCM_I16 => (meta.sample_frames as u64) * (channels as u64) * 2,
            AUDIO_FMT_IMA_ADPCM => {
                // 64 frames per 36-byte IMA block per channel:
                // 2B pred_i16 (frame 0) + 1B step_idx + 1B pad + 32B nibbles (63 active + 1 pad)
                let blocks = (meta.sample_frames as u64).div_ceil(IMA_ADPCM_BLOCK_FRAMES as u64);
                blocks * (IMA_ADPCM_BLOCK_BYTES as u64) * (channels as u64)
            }
            _ => return false,
        };

        let end_byte = (meta.slab_byte_offset as u64).saturating_add(required_bytes);
        if end_byte > (DSP_SLAB_CAPACITY_BYTES as u64) {
            return false;
        }
        // Require natural sample alignment inside `SampleSlab`
        let align_mask = match format {
            AUDIO_FMT_PCM_F32 => 3,
            AUDIO_FMT_PCM_I16 => 1,
            _ => 1,
        };
        if (meta.slab_byte_offset & align_mask) != 0 {
            return false;
        }

        let loop_end = if meta.loop_end_frame > 0 && meta.loop_end_frame <= meta.sample_frames {
            meta.loop_end_frame
        } else {
            meta.sample_frames
        };
        let loop_start = if meta.loop_start_frame < loop_end {
            meta.loop_start_frame
        } else {
            0
        };
        let sr = if meta.sample_rate_hz >= 8_000 && meta.sample_rate_hz <= 192_000 {
            meta.sample_rate_hz
        } else {
            48_000
        };

        let gen_id = self.next_commit_gen.wrapping_add(1).max(1);
        self.next_commit_gen = gen_id;

        self.entries[idx] = AssetEntry {
            slab_byte_offset: meta.slab_byte_offset,
            sample_frames: meta.sample_frames,
            loop_start_frame: loop_start,
            loop_end_frame: loop_end,
            sample_rate_hz: sr,
            commit_gen: gen_id,
            channels,
            format,
            stream_slot,
            ready: true,
        };
        true
    }

    /// Synthesizes 8 multi-layer Ciné-Réel SFX/VO/Music/Ambience assets (`Assets 0..=7`)
    /// directly into the bottom of `slab` at `dsp_init(sample_rate)` across `8_000..=192_000 Hz`.
    #[cfg(feature = "procedural-bank")]
    pub fn init_procedural_bank(&mut self, slab: &mut SampleSlab, sample_rate_hz: f32) {
        let sr = clamp_f32(sample_rate_hz, 8_000.0, 192_000.0);
        let sr_u32 = sr as u32;
        let inv_sr = 1.0 / sr;
        let mut cursor_bytes: usize = 0;
        let mut rng = XorShift32::new(0x3E47_A0D1);

        let one_pole_alpha = |fc_hz: f32| -> f32 {
            1.0 - fast_exp(-TAU * clamp_f32(fc_hz, 40.0, 0.44 * sr) * inv_sr)
        };

        let mut alloc_f32 = |asset_id: u32, frames: u32, channels: u8, looping: bool| -> usize {
            cursor_bytes = (cursor_bytes + 63) & !63;
            let start = cursor_bytes;
            let bytes = (frames as usize) * (channels as usize) * 4;
            assert!(
                start + bytes <= DSP_SLAB_CAPACITY_BYTES,
                "procedural bank exceeds static sample slab"
            );
            cursor_bytes += bytes;
            self.entries[asset_id as usize] = AssetEntry {
                slab_byte_offset: start as u32,
                sample_frames: frames,
                loop_start_frame: 0,
                loop_end_frame: if looping { frames } else { 0 },
                sample_rate_hz: sr_u32,
                commit_gen: 1,
                channels,
                format: AUDIO_FMT_PCM_F32,
                stream_slot: 0xFF,
                ready: true,
            };
            start
        };

        // 0: Kinetic Rifle / Projectile Shot (0.28s mono: Attack Crack + Metallic Body + 65Hz Sub Weight)
        {
            let frames = ((0.28 * sr) as u32).max(64);
            let off = alloc_f32(ASSET_SFX_RIFLE_SHOT, frames, 1, false);
            // SAFETY: `alloc_f32` verifies `off + frames * 4 <= DSP_SLAB_CAPACITY_BYTES` and 64-byte
            // alignment on `slab.0`, giving exclusive mutable access to `[off..off + frames * 4]`.
            let dst = unsafe {
                core::slice::from_raw_parts_mut(
                    slab.0.as_mut_ptr().add(off) as *mut f32,
                    frames as usize,
                )
            };
            let a_noise = one_pole_alpha(3_290.0);
            let mut lp_noise = 0.0f32;
            for (i, out) in dst.iter_mut().enumerate() {
                let t = (i as f32) * inv_sr;
                let n = rng.next_bipolar();
                lp_noise += a_noise * (n - lp_noise);
                let crack = n * fast_exp(-t * 180.0) * 0.65;
                let body =
                    (fast_sin(TAU * 420.0 * t) * 0.5 + lp_noise * 0.5) * fast_exp(-t * 28.0) * 0.55;
                let sub = fast_sin(TAU * (95.0 - 40.0 * (t * 3.5).min(1.0)) * t)
                    * fast_exp(-t * 16.0)
                    * 0.55;
                *out = clamp_f32(crack + body + sub, -0.98, 0.98);
            }
        }

        // 1: Metallic Ricochet / Rigid-Body Impact (0.32s mono)
        {
            let frames = ((0.32 * sr) as u32).max(64);
            let off = alloc_f32(ASSET_SFX_RICOCHET_IMPACT, frames, 1, false);
            // SAFETY: `alloc_f32` guarantees 64-byte aligned, non-overlapping bounds within `slab.0`.
            let dst = unsafe {
                core::slice::from_raw_parts_mut(
                    slab.0.as_mut_ptr().add(off) as *mut f32,
                    frames as usize,
                )
            };
            let nyq_cap = 0.44 * sr;
            let f1 = (1380.0f32).min(nyq_cap);
            let f2 = (2490.0f32).min(nyq_cap);
            let f3 = (3810.0f32).min(nyq_cap);
            for (i, out) in dst.iter_mut().enumerate() {
                let t = (i as f32) * inv_sr;
                let transient = rng.next_bipolar() * fast_exp(-t * 240.0) * 0.55;
                let modal = (fast_sin(TAU * f1 * t) * 0.45
                    + fast_sin(TAU * f2 * t * (1.0 + 0.12 * t)) * 0.35
                    + fast_sin(TAU * f3 * t) * 0.20)
                    * fast_exp(-t * 18.0)
                    * 0.55;
                let thud = fast_sin(TAU * 110.0 * t) * fast_exp(-t * 35.0) * 0.35;
                *out = clamp_f32(transient + modal + thud, -0.95, 0.95);
            }
        }

        // 2: Tactical Footstep Concrete (0.15s mono)
        {
            let frames = ((0.15 * sr) as u32).max(64);
            let off = alloc_f32(ASSET_SFX_FOOTSTEP_CONCRETE, frames, 1, false);
            // SAFETY: `alloc_f32` guarantees 64-byte aligned, non-overlapping bounds within `slab.0`.
            let dst = unsafe {
                core::slice::from_raw_parts_mut(
                    slab.0.as_mut_ptr().add(off) as *mut f32,
                    frames as usize,
                )
            };
            let a_heel = one_pole_alpha(1_900.0);
            let mut filt = 0.0f32;
            for (i, out) in dst.iter_mut().enumerate() {
                let t = (i as f32) * inv_sr;
                let n = rng.next_bipolar();
                filt += a_heel * (n - filt);
                let heel = filt * fast_exp(-t * 65.0) * 0.65;
                let floor = fast_sin(TAU * 72.0 * t) * fast_exp(-t * 42.0) * 0.45;
                *out = clamp_f32(heel + floor, -0.9, 0.9);
            }
        }

        // 3: Heavy Explosion (0.85s mono)
        {
            let frames = ((0.85 * sr) as u32).max(64);
            let off = alloc_f32(ASSET_SFX_EXPLOSION, frames, 1, false);
            // SAFETY: `alloc_f32` guarantees 64-byte aligned, non-overlapping bounds within `slab.0`.
            let dst = unsafe {
                core::slice::from_raw_parts_mut(
                    slab.0.as_mut_ptr().add(off) as *mut f32,
                    frames as usize,
                )
            };
            let a_rumble = one_pole_alpha(636.0);
            let mut rumble = 0.0f32;
            for (i, out) in dst.iter_mut().enumerate() {
                let t = (i as f32) * inv_sr;
                let n = rng.next_bipolar();
                rumble += a_rumble * (n - rumble);
                let blast = n * fast_exp(-t * 45.0) * 0.55;
                let roar = rumble * fast_exp(-t * 4.2) * 0.85;
                let sub = fast_sin(TAU * 42.0 * t) * fast_exp(-t * 5.5) * 0.60;
                *out = clamp_f32(blast + roar + sub, -0.98, 0.98);
            }
        }

        // 4: Critical Hitmarker / UI Ping (0.12s mono)
        {
            let frames = ((0.12 * sr) as u32).max(64);
            let off = alloc_f32(ASSET_SFX_CRITICAL_PING, frames, 1, false);
            // SAFETY: `alloc_f32` guarantees 64-byte aligned, non-overlapping bounds within `slab.0`.
            let dst = unsafe {
                core::slice::from_raw_parts_mut(
                    slab.0.as_mut_ptr().add(off) as *mut f32,
                    frames as usize,
                )
            };
            let nyq_cap = 0.44 * sr;
            let f1 = (1760.0f32).min(nyq_cap);
            let f2 = (2637.0f32).min(nyq_cap);
            for (i, out) in dst.iter_mut().enumerate() {
                let t = (i as f32) * inv_sr;
                let env = fast_exp(-t * 36.0);
                *out = (fast_sin(TAU * f1 * t) * 0.65 + fast_sin(TAU * f2 * t) * 0.35) * env * 0.7;
            }
        }

        // 5: Synthetic Vocal Presence Burst (0.50s mono, centered around 1.2-2.8 kHz formants)
        {
            let frames = ((0.50 * sr) as u32).max(64);
            let off = alloc_f32(ASSET_VO_SYNTH_DIALOGUE, frames, 1, false);
            // SAFETY: `alloc_f32` guarantees 64-byte aligned, non-overlapping bounds within `slab.0`.
            let dst = unsafe {
                core::slice::from_raw_parts_mut(
                    slab.0.as_mut_ptr().add(off) as *mut f32,
                    frames as usize,
                )
            };
            let f_hi = (2400.0f32).min(0.44 * sr);
            for (i, out) in dst.iter_mut().enumerate() {
                let t = (i as f32) * inv_sr;
                let f0 = 145.0 + 12.0 * fast_sin(TAU * 5.5 * t);
                let formant1 = fast_sin(TAU * (f0 * 5.0) * t) * 0.45;
                let formant2 = fast_sin(TAU * f_hi * t) * (0.35 + 0.15 * fast_sin(TAU * f0 * t));
                let env = (t * 40.0).min(1.0) * ((0.50 - t) * 25.0).clamp(0.0, 1.0);
                *out = clamp_f32((formant1 + formant2) * env * 0.85, -0.95, 0.95);
            }
        }

        // 6: Adaptive Combat Music Stem Loop (1.00s seamless mono/2D stem @ 120 BPM)
        {
            let frames = sr_u32;
            let off = alloc_f32(ASSET_MUSIC_COMBAT_STEM, frames, 1, true);
            // SAFETY: `alloc_f32` guarantees 64-byte aligned, non-overlapping bounds within `slab.0`.
            let dst = unsafe {
                core::slice::from_raw_parts_mut(
                    slab.0.as_mut_ptr().add(off) as *mut f32,
                    frames as usize,
                )
            };
            for (i, out) in dst.iter_mut().enumerate() {
                let t = (i as f32) * inv_sr;
                let beat_t = t % 0.5;
                let pulse_env = fast_exp(-beat_t * 9.0);
                let bass =
                    (fast_sin(TAU * 55.0 * t) * 0.6 + fast_sin(TAU * 110.0 * t) * 0.4) * pulse_env;
                let pad = fast_sin(TAU * 220.0 * t) * 0.20 + fast_sin(TAU * 330.0 * t) * 0.15;
                *out = clamp_f32((bass * 0.55 + pad) * 0.7, -0.9, 0.9);
            }
        }

        // 7: Hamasaki Decorrelated Stereo Ambience Bed (1.00s true overlap-add seamless 2ch loop)
        {
            let frames = sr_u32;
            let off = alloc_f32(ASSET_AMB_DECORRELATED_WIND, frames, 2, true);
            // SAFETY: `alloc_f32` guarantees 64-byte aligned, non-overlapping bounds within `slab.0`
            // covering `frames * 2 * 4` bytes.
            let dst = unsafe {
                core::slice::from_raw_parts_mut(
                    slab.0.as_mut_ptr().add(off) as *mut f32,
                    (frames as usize) * 2,
                )
            };
            let a_wind = one_pole_alpha(312.0);
            let mut lp_l = 0.0f32;
            let mut lp_r = 0.0f32;
            let n_frames = frames as usize;
            let xfade = (((0.025 * sr) as usize).max(64)).min(n_frames / 4);
            // Warm up filter state for 128 samples so loop start matches steady-state RMS
            for _ in 0..128 {
                lp_l += a_wind * (rng.next_bipolar() - lp_l);
                lp_r += a_wind * (rng.next_bipolar() - lp_r);
            }
            for i in 0..n_frames {
                lp_l += a_wind * (rng.next_bipolar() - lp_l);
                lp_r += a_wind * (rng.next_bipolar() - lp_r);
                dst[i * 2] = lp_l * 0.45;
                dst[i * 2 + 1] = lp_r * 0.45;
            }
            // Equal-power overlap-add tail onto head (`0..xfade`) for seamless constant-RMS loop!
            let inv_xfade = 1.0 / (xfade as f32);
            for i in 0..xfade {
                lp_l += a_wind * (rng.next_bipolar() - lp_l);
                lp_r += a_wind * (rng.next_bipolar() - lp_r);
                let tail_l = lp_l * 0.45;
                let tail_r = lp_r * 0.45;
                let theta = ((i as f32) + 0.5) * inv_xfade * (PI * 0.5);
                let w_head = fast_sin(theta);
                let w_tail = fast_cos(theta);
                dst[i * 2] = dst[i * 2] * w_head + tail_l * w_tail;
                dst[i * 2 + 1] = dst[i * 2 + 1] * w_head + tail_r * w_tail;
            }
        }

        self.user_slab_offset = ((cursor_bytes + 63) & !63) as u32;
    }
}

// Standard IMA-ADPCM step table for 4:1 compressed SFX blocks.
const IMA_STEP_TABLE: [i32; 89] = [
    7, 8, 9, 10, 11, 12, 13, 14, 16, 17, 19, 21, 23, 25, 28, 31, 34, 37, 41, 45, 50, 55, 60, 66,
    73, 80, 88, 97, 107, 118, 130, 143, 157, 173, 190, 209, 230, 253, 279, 307, 337, 371, 408, 449,
    494, 544, 598, 658, 724, 796, 876, 963, 1060, 1166, 1282, 1411, 1552, 1707, 1878, 2066, 2272,
    2499, 2749, 3024, 3327, 3660, 4026, 4428, 4871, 5358, 5894, 6484, 7132, 7845, 8630, 9493,
    10442, 11487, 12635, 13899, 15289, 16818, 18500, 20350, 22385, 24623, 27086, 29794, 32767,
];
const IMA_INDEX_TABLE: [i32; 16] = [-1, -1, -1, -1, 2, 4, 6, 8, -1, -1, -1, -1, 2, 4, 6, 8];

/// Single decoded 64-frame stereo IMA-ADPCM cache slot keyed by `(slab_offset, commit_gen, block_idx)`.
#[derive(Copy, Clone)]
pub struct ImaAdpcmSlot {
    pub block_idx: u32,
    pub slab_offset: u32,
    pub commit_gen: u32,
    pub valid: bool,
    pub pcm: [[i16; 2]; IMA_ADPCM_BLOCK_FRAMES],
}

impl ImaAdpcmSlot {
    #[inline]
    pub const fn zeroed() -> Self {
        Self {
            block_idx: 0,
            slab_offset: 0,
            commit_gen: 0,
            valid: false,
            pcm: [[0; 2]; IMA_ADPCM_BLOCK_FRAMES],
        }
    }
}

/// 2-slot LRU decoded 64-frame stereo IMA-ADPCM block cache (`.bss`-zeroed).
///
/// Holding 2 blocks eliminates Catmull-Rom 4-point cross-boundary thrashing completely:
/// when interpolation taps `[f0-1, f0, f0+1, f0+2]` straddle a 64-frame block boundary,
/// both adjacent blocks stay resident (`O(1)` lookup, zero duplicate decodes).
#[derive(Copy, Clone)]
pub struct ImaAdpcmBlockCache {
    pub slots: [ImaAdpcmSlot; 2],
    pub next_evict: u8,
}

impl ImaAdpcmBlockCache {
    #[inline]
    pub const fn zeroed() -> Self {
        Self {
            slots: [ImaAdpcmSlot::zeroed(); 2],
            next_evict: 0,
        }
    }

    #[inline]
    pub fn invalidate(&mut self) {
        self.slots[0].valid = false;
        self.slots[1].valid = false;
        self.next_evict = 0;
    }

    #[inline(always)]
    fn ensure_block(
        &mut self,
        bytes: &[u8],
        base: usize,
        commit_gen: u32,
        block_idx: usize,
        channels: usize,
    ) -> usize {
        let blk_u32 = block_idx as u32;
        let base_u32 = base as u32;
        let s0 = &self.slots[0];
        if s0.valid
            && s0.block_idx == blk_u32
            && s0.slab_offset == base_u32
            && s0.commit_gen == commit_gen
        {
            self.next_evict = 1;
            return 0;
        }
        let s1 = &self.slots[1];
        if s1.valid
            && s1.block_idx == blk_u32
            && s1.slab_offset == base_u32
            && s1.commit_gen == commit_gen
        {
            self.next_evict = 0;
            return 1;
        }

        self.decode_miss(bytes, base, commit_gen, block_idx, channels)
    }

    #[cold]
    #[inline(never)]
    fn decode_miss(
        &mut self,
        bytes: &[u8],
        base: usize,
        commit_gen: u32,
        block_idx: usize,
        channels: usize,
    ) -> usize {
        let ev = (self.next_evict & 1) as usize;
        let slot = &mut self.slots[ev];
        decode_ima_channel_block(bytes, base, block_idx, channels, 0, &mut slot.pcm, 0);
        if channels == 2 {
            decode_ima_channel_block(bytes, base, block_idx, channels, 1, &mut slot.pcm, 1);
        } else {
            for frame in &mut slot.pcm {
                frame[1] = frame[0];
            }
        }
        slot.block_idx = block_idx as u32;
        slot.slab_offset = base as u32;
        slot.commit_gen = commit_gen;
        slot.valid = true;
        self.next_evict = (ev ^ 1) as u8;
        ev
    }
}

/// Reads a sanitized stereo frame `(L, R)` at integer `frame_idx` from `entry` inside `slab`
/// using $O(1)$ direct indexing for PCM and $O(1)$ 2-slot block caching for IMA-ADPCM.
#[inline]
pub(crate) fn fetch_asset_frame_stereo_cached(
    slab: &SampleSlab,
    entry: &AssetEntry,
    frame_idx: u32,
    adpcm_cache: &mut ImaAdpcmBlockCache,
) -> (f32, f32) {
    if !entry.ready || entry.sample_frames == 0 || (entry.channels != 1 && entry.channels != 2) {
        return (0.0, 0.0);
    }
    let f = if frame_idx < entry.sample_frames {
        frame_idx as usize
    } else {
        (entry.sample_frames - 1) as usize
    };
    let base = entry.slab_byte_offset as usize;
    let ch = entry.channels as usize;

    match entry.format {
        AUDIO_FMT_PCM_F32 => {
            let byte_off = base + f * ch * 4;
            if (byte_off & 3) != 0 || byte_off + ch * 4 > DSP_SLAB_CAPACITY_BYTES {
                return (0.0, 0.0);
            }
            // SAFETY: Guard above verifies 4-byte alignment and `byte_off + ch * 4 <= DSP_SLAB_CAPACITY_BYTES`.
            unsafe {
                let ptr = slab.0.as_ptr().add(byte_off) as *const f32;
                let l = sanitize_scalar(*ptr);
                let r = if ch == 2 {
                    sanitize_scalar(*ptr.add(1))
                } else {
                    l
                };
                (l, r)
            }
        }
        AUDIO_FMT_PCM_I16 => {
            let byte_off = base + f * ch * 2;
            if (byte_off & 1) != 0 || byte_off + ch * 2 > DSP_SLAB_CAPACITY_BYTES {
                return (0.0, 0.0);
            }
            // Integer i16 * (1/32768) is strictly finite and never subnormal (`0.0` or `>= 3.05e-5`).
            // SAFETY: Guard above verifies 2-byte alignment and `byte_off + ch * 2 <= DSP_SLAB_CAPACITY_BYTES`.
            unsafe {
                let ptr = slab.0.as_ptr().add(byte_off) as *const i16;
                let l = (*ptr as f32) * (1.0 / 32768.0);
                let r = if ch == 2 {
                    (*ptr.add(1) as f32) * (1.0 / 32768.0)
                } else {
                    l
                };
                (l, r)
            }
        }
        AUDIO_FMT_IMA_ADPCM => {
            let block_idx = f >> 6;
            let in_block = f & 63;
            let slot_idx = adpcm_cache.ensure_block(&slab.0, base, entry.commit_gen, block_idx, ch);
            let pair = adpcm_cache.slots[slot_idx].pcm[in_block];
            (
                (pair[0] as f32) * (1.0 / 32768.0),
                (pair[1] as f32) * (1.0 / 32768.0),
            )
        }
        _ => (0.0, 0.0),
    }
}

#[inline(never)]
fn fetch_ima_adpcm_mono(
    slab: &SampleSlab,
    base: usize,
    commit_gen: u32,
    f: usize,
    ch: usize,
    adpcm_cache: &mut ImaAdpcmBlockCache,
) -> f32 {
    let block_idx = f >> 6;
    let in_block = f & 63;
    let slot_idx = adpcm_cache.ensure_block(&slab.0, base, commit_gen, block_idx, ch);
    let pair = adpcm_cache.slots[slot_idx].pcm[in_block];
    if ch == 2 {
        ((pair[0] as i32 + pair[1] as i32) as f32) * (0.5 / 32768.0)
    } else {
        (pair[0] as f32) * (1.0 / 32768.0)
    }
}

/// Fast mono-first sample fetch for 3D point-source voices and mono assets.
///
/// Averages stereo channels directly into a single scalar before resampling so 3D voices
/// execute 1× Catmull-Rom instead of 2× and skip redundant sanitizations on integer PCM/ADPCM.
#[inline]
pub(crate) fn fetch_asset_frame_mono_cached(
    slab: &SampleSlab,
    entry: &AssetEntry,
    frame_idx: u32,
    adpcm_cache: &mut ImaAdpcmBlockCache,
) -> f32 {
    if !entry.ready || entry.sample_frames == 0 || (entry.channels != 1 && entry.channels != 2) {
        return 0.0;
    }
    let f = if frame_idx < entry.sample_frames {
        frame_idx as usize
    } else {
        (entry.sample_frames - 1) as usize
    };
    let base = entry.slab_byte_offset as usize;
    let ch = entry.channels as usize;

    match entry.format {
        AUDIO_FMT_PCM_F32 => {
            let byte_off = base + f * ch * 4;
            if (byte_off & 3) != 0 || byte_off + ch * 4 > DSP_SLAB_CAPACITY_BYTES {
                return 0.0;
            }
            // SAFETY: Guard above verifies 4-byte alignment and `byte_off + ch * 4 <= DSP_SLAB_CAPACITY_BYTES`.
            unsafe {
                let ptr = slab.0.as_ptr().add(byte_off) as *const f32;
                let l = sanitize_scalar(*ptr);
                if ch == 2 {
                    0.5 * (l + sanitize_scalar(*ptr.add(1)))
                } else {
                    l
                }
            }
        }
        AUDIO_FMT_PCM_I16 => {
            let byte_off = base + f * ch * 2;
            if (byte_off & 1) != 0 || byte_off + ch * 2 > DSP_SLAB_CAPACITY_BYTES {
                return 0.0;
            }
            // SAFETY: Guard above verifies 2-byte alignment and `byte_off + ch * 2 <= DSP_SLAB_CAPACITY_BYTES`.
            unsafe {
                let ptr = slab.0.as_ptr().add(byte_off) as *const i16;
                if ch == 2 {
                    ((*ptr as i32 + *ptr.add(1) as i32) as f32) * (0.5 / 32768.0)
                } else {
                    (*ptr as f32) * (1.0 / 32768.0)
                }
            }
        }
        AUDIO_FMT_IMA_ADPCM => {
            fetch_ima_adpcm_mono(slab, base, entry.commit_gen, f, ch, adpcm_cache)
        }
        _ => 0.0,
    }
}

/// Decodes one 36-byte IMA-ADPCM channel block (64 frames: header `pred_i16` + 63 nibbles)
/// into `dst_pcm[0..64][dst_ch]` in a single sequential pass.
#[inline(never)]
fn decode_ima_channel_block(
    bytes: &[u8],
    base: usize,
    block_idx: usize,
    channels: usize,
    ch_idx: usize,
    dst_pcm: &mut [[i16; 2]; IMA_ADPCM_BLOCK_FRAMES],
    dst_ch: usize,
) {
    let block_off = base + (block_idx * channels + ch_idx) * IMA_ADPCM_BLOCK_BYTES;
    if block_off + IMA_ADPCM_BLOCK_BYTES > bytes.len() {
        for frame in dst_pcm.iter_mut() {
            frame[dst_ch] = 0;
        }
        return;
    }

    let mut pred = i16::from_le_bytes([bytes[block_off], bytes[block_off + 1]]) as i32;
    let mut step_idx = (bytes[block_off + 2] as i32).clamp(0, 88);
    dst_pcm[0][dst_ch] = pred as i16;

    for s in 0..(IMA_ADPCM_BLOCK_FRAMES - 1) {
        let b = bytes[block_off + 4 + (s >> 1)];
        let nibble = if (s & 1) == 0 { b & 0x0F } else { b >> 4 } as usize;
        let step = IMA_STEP_TABLE[step_idx as usize];
        let mut diff = step >> 3;
        if (nibble & 1) != 0 {
            diff += step >> 2;
        }
        if (nibble & 2) != 0 {
            diff += step >> 1;
        }
        if (nibble & 4) != 0 {
            diff += step;
        }
        if (nibble & 8) != 0 {
            pred = (pred - diff).max(-32768);
        } else {
            pred = (pred + diff).min(32767);
        }
        step_idx = (step_idx + IMA_INDEX_TABLE[nibble]).clamp(0, 88);
        dst_pcm[s + 1][dst_ch] = pred as i16;
    }
}

/// Encodes up to 64 mono `i16` samples into one 36-byte IMA-ADPCM block matching
/// `decode_ima_channel_block` and `commit_asset` framing (header `pred_i16` = sample 0,
/// nibbles `0..62` = samples `1..=63`, nibble `63` = `0`).
#[cfg(any(test, feature = "encoder"))]
pub fn encode_ima_adpcm_block_64(samples: &[i16], dst: &mut [u8; IMA_ADPCM_BLOCK_BYTES]) {
    dst.fill(0);
    if samples.is_empty() {
        return;
    }
    let mut pred = samples[0] as i32;
    let mut step_idx = 0i32;
    let hdr = (pred as i16).to_le_bytes();
    dst[0] = hdr[0];
    dst[1] = hdr[1];
    dst[2] = step_idx as u8;
    dst[3] = 0;

    for s in 0..(IMA_ADPCM_BLOCK_FRAMES - 1) {
        let target = if s + 1 < samples.len() {
            samples[s + 1] as i32
        } else {
            pred
        };
        let step = IMA_STEP_TABLE[step_idx as usize];
        let mut delta = target - pred;
        let mut nibble = 0u8;
        if delta < 0 {
            nibble |= 8;
            delta = -delta;
        }
        let mut diff = step >> 3;
        if delta >= step {
            nibble |= 4;
            delta -= step;
            diff += step;
        }
        let half = step >> 1;
        if delta >= half {
            nibble |= 2;
            delta -= half;
            diff += half;
        }
        let quarter = step >> 2;
        if delta >= quarter {
            nibble |= 1;
            diff += quarter;
        }
        if (nibble & 8) != 0 {
            pred = (pred - diff).max(-32768);
        } else {
            pred = (pred + diff).min(32767);
        }
        step_idx = (step_idx + IMA_INDEX_TABLE[nibble as usize]).clamp(0, 88);

        let byte_idx = 4 + (s >> 1);
        if (s & 1) == 0 {
            dst[byte_idx] |= nibble & 0x0F;
        } else {
            dst[byte_idx] |= (nibble & 0x0F) << 4;
        }
    }
}
