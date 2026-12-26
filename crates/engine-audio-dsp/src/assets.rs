//! 56 MiB Static Sample Slab, `CommitAsset` Registry, $O(1)$ Cached PCM/IMA-ADPCM Fetch &
//! Built-In Procedural Multi-Layer Ciné-Réel SFX Bank (`assets.rs`).
//!
//! Zero heap allocation, zero `memory.grow()`. All resident SFX and 4-stream circular staging
//! buffers reside inside `SampleSlab` (`56 MiB = 58,720,256 B`, 64-byte aligned in `.bss`).

use crate::math::{clamp_f32, fast_exp, fast_sin, XorShift32};
use crate::simd::sanitize_scalar;
use core::f32::consts::TAU;
use engine_abi::{
    AudioAssetCommitPayload, AUDIO_FMT_IMA_ADPCM, AUDIO_FMT_PCM_F32, AUDIO_FMT_PCM_I16,
};

/// 56.0 MiB static sample slab inside the fixed 64.0 MiB Audio Wasm linear memory.
pub const DSP_SLAB_CAPACITY_BYTES: usize = 56 * 1024 * 1024;

/// Maximum registered audio assets (`0..7` built-in procedural SFX, `8..511` runtime `CommitAsset`).
pub const MAX_AUDIO_ASSETS: usize = 512;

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

#[derive(Copy, Clone)]
pub struct AssetEntry {
    pub slab_byte_offset: u32,
    pub sample_frames: u32,
    pub loop_start_frame: u32,
    pub loop_end_frame: u32,
    pub sample_rate_hz: u32,
    pub channels: u8,
    pub format: u8,
    pub stream_slot: u8,
    pub ready: bool,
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
            channels: 1,
            format: AUDIO_FMT_PCM_F32,
            stream_slot: 0xFF,
            ready: false,
        }
    }
}

pub struct AssetRegistry {
    pub entries: [AssetEntry; MAX_AUDIO_ASSETS],
    pub user_slab_offset: u32,
}

impl AssetRegistry {
    /// Strictly all-zero `.bss` constructor.
    #[inline]
    pub const fn zeroed() -> Self {
        Self {
            entries: [AssetEntry::zeroed(); MAX_AUDIO_ASSETS],
            user_slab_offset: 0,
        }
    }

    #[inline]
    pub fn reset(&mut self) {
        self.entries.fill(AssetEntry::empty());
        self.user_slab_offset = 0;
    }

    /// Validates and commits an uploaded PCM/IMA-ADPCM asset (`opcode = 7 CommitAsset`).
    /// Rejects out-of-bounds descriptors cleanly so untrusted packets can never read outside `SampleSlab`.
    pub fn commit_asset(&mut self, asset_id: u32, meta: AudioAssetCommitPayload) -> bool {
        let idx = asset_id as usize;
        if idx >= MAX_AUDIO_ASSETS || meta.sample_frames == 0 {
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

        self.entries[idx] = AssetEntry {
            slab_byte_offset: meta.slab_byte_offset,
            sample_frames: meta.sample_frames,
            loop_start_frame: loop_start,
            loop_end_frame: loop_end,
            sample_rate_hz: sr,
            channels,
            format,
            stream_slot,
            ready: true,
        };
        true
    }

    /// Synthesizes 8 multi-layer Ciné-Réel SFX/VO/Music/Ambience assets (`Assets 0..=7`)
    /// directly into the bottom of `slab` at `dsp_init(sample_rate)` (`~1.0 MiB` @ 48 kHz).
    pub fn init_procedural_bank(&mut self, slab: &mut SampleSlab, sample_rate_hz: f32) {
        let sr = clamp_f32(sample_rate_hz, 22_050.0, 96_000.0);
        let sr_u32 = sr as u32;
        let inv_sr = 1.0 / sr;
        let mut cursor_bytes: usize = 0;
        let mut rng = XorShift32::new(0x3E47_A0D1);

        let mut alloc_f32 = |asset_id: u32, frames: u32, channels: u8, looping: bool| -> usize {
            cursor_bytes = (cursor_bytes + 63) & !63;
            let start = cursor_bytes;
            let bytes = (frames as usize) * (channels as usize) * 4;
            cursor_bytes += bytes;
            self.entries[asset_id as usize] = AssetEntry {
                slab_byte_offset: start as u32,
                sample_frames: frames,
                loop_start_frame: 0,
                loop_end_frame: if looping { frames } else { 0 },
                sample_rate_hz: sr_u32,
                channels,
                format: AUDIO_FMT_PCM_F32,
                stream_slot: 0xFF,
                ready: true,
            };
            start
        };

        // 0: Kinetic Rifle / Projectile Shot (0.28s mono: Attack Crack + Metallic Body + 65Hz Sub Weight)
        {
            let frames = (0.28 * sr) as u32;
            let off = alloc_f32(ASSET_SFX_RIFLE_SHOT, frames, 1, false);
            let dst = unsafe {
                core::slice::from_raw_parts_mut(
                    slab.0.as_mut_ptr().add(off) as *mut f32,
                    frames as usize,
                )
            };
            let mut lp_noise = 0.0f32;
            for (i, out) in dst.iter_mut().enumerate() {
                let t = (i as f32) * inv_sr;
                let n = rng.next_bipolar();
                lp_noise += 0.35 * (n - lp_noise);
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
            let frames = (0.32 * sr) as u32;
            let off = alloc_f32(ASSET_SFX_RICOCHET_IMPACT, frames, 1, false);
            let dst = unsafe {
                core::slice::from_raw_parts_mut(
                    slab.0.as_mut_ptr().add(off) as *mut f32,
                    frames as usize,
                )
            };
            for (i, out) in dst.iter_mut().enumerate() {
                let t = (i as f32) * inv_sr;
                let transient = rng.next_bipolar() * fast_exp(-t * 240.0) * 0.55;
                let modal = (fast_sin(TAU * 1380.0 * t) * 0.45
                    + fast_sin(TAU * 2490.0 * t * (1.0 + 0.12 * t)) * 0.35
                    + fast_sin(TAU * 3810.0 * t) * 0.20)
                    * fast_exp(-t * 18.0)
                    * 0.55;
                let thud = fast_sin(TAU * 110.0 * t) * fast_exp(-t * 35.0) * 0.35;
                *out = clamp_f32(transient + modal + thud, -0.95, 0.95);
            }
        }

        // 2: Tactical Footstep Concrete (0.15s mono)
        {
            let frames = (0.15 * sr) as u32;
            let off = alloc_f32(ASSET_SFX_FOOTSTEP_CONCRETE, frames, 1, false);
            let dst = unsafe {
                core::slice::from_raw_parts_mut(
                    slab.0.as_mut_ptr().add(off) as *mut f32,
                    frames as usize,
                )
            };
            let mut filt = 0.0f32;
            for (i, out) in dst.iter_mut().enumerate() {
                let t = (i as f32) * inv_sr;
                let n = rng.next_bipolar();
                filt += 0.22 * (n - filt);
                let heel = filt * fast_exp(-t * 65.0) * 0.65;
                let floor = fast_sin(TAU * 72.0 * t) * fast_exp(-t * 42.0) * 0.45;
                *out = clamp_f32(heel + floor, -0.9, 0.9);
            }
        }

        // 3: Heavy Explosion (0.85s mono)
        {
            let frames = (0.85 * sr) as u32;
            let off = alloc_f32(ASSET_SFX_EXPLOSION, frames, 1, false);
            let dst = unsafe {
                core::slice::from_raw_parts_mut(
                    slab.0.as_mut_ptr().add(off) as *mut f32,
                    frames as usize,
                )
            };
            let mut rumble = 0.0f32;
            for (i, out) in dst.iter_mut().enumerate() {
                let t = (i as f32) * inv_sr;
                let n = rng.next_bipolar();
                rumble += 0.08 * (n - rumble);
                let blast = n * fast_exp(-t * 45.0) * 0.55;
                let roar = rumble * fast_exp(-t * 4.2) * 0.85;
                let sub = fast_sin(TAU * 42.0 * t) * fast_exp(-t * 5.5) * 0.60;
                *out = clamp_f32(blast + roar + sub, -0.98, 0.98);
            }
        }

        // 4: Critical Hitmarker / UI Ping (0.12s mono)
        {
            let frames = (0.12 * sr) as u32;
            let off = alloc_f32(ASSET_SFX_CRITICAL_PING, frames, 1, false);
            let dst = unsafe {
                core::slice::from_raw_parts_mut(
                    slab.0.as_mut_ptr().add(off) as *mut f32,
                    frames as usize,
                )
            };
            for (i, out) in dst.iter_mut().enumerate() {
                let t = (i as f32) * inv_sr;
                let env = fast_exp(-t * 36.0);
                *out = (fast_sin(TAU * 1760.0 * t) * 0.65 + fast_sin(TAU * 2637.0 * t) * 0.35)
                    * env
                    * 0.7;
            }
        }

        // 5: Synthetic Vocal Presence Burst (0.50s mono, centered around 1.2-2.8 kHz formants)
        {
            let frames = (0.50 * sr) as u32;
            let off = alloc_f32(ASSET_VO_SYNTH_DIALOGUE, frames, 1, false);
            let dst = unsafe {
                core::slice::from_raw_parts_mut(
                    slab.0.as_mut_ptr().add(off) as *mut f32,
                    frames as usize,
                )
            };
            for (i, out) in dst.iter_mut().enumerate() {
                let t = (i as f32) * inv_sr;
                let f0 = 145.0 + 12.0 * fast_sin(TAU * 5.5 * t);
                let formant1 = fast_sin(TAU * (f0 * 5.0) * t) * 0.45;
                let formant2 = fast_sin(TAU * 2400.0 * t) * (0.35 + 0.15 * fast_sin(TAU * f0 * t));
                let env = (t * 40.0).min(1.0) * ((0.50 - t) * 25.0).clamp(0.0, 1.0);
                *out = clamp_f32((formant1 + formant2) * env * 0.85, -0.95, 0.95);
            }
        }

        // 6: Adaptive Combat Music Stem Loop (1.00s seamless mono/2D stem @ 120 BPM)
        {
            let frames = sr_u32;
            let off = alloc_f32(ASSET_MUSIC_COMBAT_STEM, frames, 1, true);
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

        // 7: Hamasaki Decorrelated Stereo Ambience Bed (1.00s seamless 2-channel interleaved loop)
        {
            let frames = sr_u32;
            let off = alloc_f32(ASSET_AMB_DECORRELATED_WIND, frames, 2, true);
            let dst = unsafe {
                core::slice::from_raw_parts_mut(
                    slab.0.as_mut_ptr().add(off) as *mut f32,
                    (frames as usize) * 2,
                )
            };
            let mut lp_l = 0.0f32;
            let mut lp_r = 0.0f32;
            let n_frames = frames as usize;
            for i in 0..n_frames {
                lp_l += 0.04 * (rng.next_bipolar() - lp_l);
                lp_r += 0.04 * (rng.next_bipolar() - lp_r);
                let edge = if i < 256 {
                    (i as f32) * (1.0 / 256.0)
                } else if i + 256 > n_frames {
                    ((n_frames - i) as f32) * (1.0 / 256.0)
                } else {
                    1.0
                };
                dst[i * 2] = lp_l * 0.45 * edge;
                dst[i * 2 + 1] = lp_r * 0.45 * edge;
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

/// Per-voice decoded 64-frame stereo IMA-ADPCM block cache (`272 B`, `.bss`-zeroed).
/// Eliminates the $O(64)$ per-sample re-decode blowup: each 64-frame block is decoded ONCE sequentially,
/// turning all 4-point cubic resampling taps inside the block into $O(1)$ array lookups.
#[derive(Copy, Clone)]
pub struct ImaAdpcmBlockCache {
    pub block_idx: u32,
    pub slab_offset: u32,
    pub valid: bool,
    pub pcm: [[i16; 2]; IMA_ADPCM_BLOCK_FRAMES],
}

impl ImaAdpcmBlockCache {
    #[inline]
    pub const fn zeroed() -> Self {
        Self {
            block_idx: 0,
            slab_offset: 0,
            valid: false,
            pcm: [[0; 2]; IMA_ADPCM_BLOCK_FRAMES],
        }
    }

    #[inline]
    pub fn invalidate(&mut self) {
        self.valid = false;
    }

    #[inline]
    fn ensure_block(&mut self, bytes: &[u8], base: usize, block_idx: usize, channels: usize) {
        if self.valid && self.block_idx == (block_idx as u32) && self.slab_offset == (base as u32) {
            return;
        }
        decode_ima_channel_block(bytes, base, block_idx, channels, 0, &mut self.pcm, 0);
        if channels == 2 {
            decode_ima_channel_block(bytes, base, block_idx, channels, 1, &mut self.pcm, 1);
        } else {
            for frame in &mut self.pcm {
                frame[1] = frame[0];
            }
        }
        self.block_idx = block_idx as u32;
        self.slab_offset = base as u32;
        self.valid = true;
    }
}

/// Reads a sanitized stereo frame `(L, R)` at integer `frame_idx` from `entry` inside `slab`
/// using $O(1)$ direct indexing for PCM and $O(1)$ amortized block caching for IMA-ADPCM.
#[inline(always)]
pub fn fetch_asset_frame_stereo_cached(
    slab: &SampleSlab,
    entry: &AssetEntry,
    frame_idx: u32,
    adpcm_cache: &mut ImaAdpcmBlockCache,
) -> (f32, f32) {
    let f = if frame_idx < entry.sample_frames {
        frame_idx as usize
    } else {
        (entry.sample_frames - 1) as usize
    };
    let base = entry.slab_byte_offset as usize;
    let ch = entry.channels as usize;

    match entry.format {
        AUDIO_FMT_PCM_F32 => unsafe {
            let ptr = (slab.0.as_ptr().add(base) as *const f32).add(f * ch);
            let l = sanitize_scalar(*ptr);
            let r = if ch == 2 {
                sanitize_scalar(*ptr.add(1))
            } else {
                l
            };
            (l, r)
        },
        AUDIO_FMT_PCM_I16 => unsafe {
            let ptr = (slab.0.as_ptr().add(base) as *const i16).add(f * ch);
            let l = (*ptr as f32) * (1.0 / 32768.0);
            let r = if ch == 2 {
                (*ptr.add(1) as f32) * (1.0 / 32768.0)
            } else {
                l
            };
            (l, r)
        },
        AUDIO_FMT_IMA_ADPCM => {
            let block_idx = f >> 6;
            let in_block = f & 63;
            adpcm_cache.ensure_block(&slab.0, base, block_idx, ch);
            let pair = adpcm_cache.pcm[in_block];
            (
                (pair[0] as f32) * (1.0 / 32768.0),
                (pair[1] as f32) * (1.0 / 32768.0),
            )
        }
        _ => (0.0, 0.0),
    }
}

/// Decodes one 36-byte IMA-ADPCM channel block (64 frames: header `pred_i16` + 63 nibbles)
/// into `dst_pcm[0..64][dst_ch]` in a single sequential pass.
#[inline]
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
