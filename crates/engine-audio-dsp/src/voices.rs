//! `16 + 2` `F32x4` `simd128` SoA Voice Engine (`64` Active Voices + `8` Click-Free `8.0 ms`
//! Shadow Steal-Fade Lanes) (`voices.rs`).
//!
//! Processes 8 sub-quanta of 16 samples per 128-sample Web Audio quantum (`0.333 ms` control rate),
//! executing 4-point Catmull-Rom fractional `pitch_q8_8` resampling, $O(1)$ block-cached IMA-ADPCM
//! decoding, 4-wide Cytomic SVF occlusion filtering, 16-sample SIMD subnormal/NaN/Inf flushing,
//! pole-safe Woodworth ITD + bounded ILD + cranial head-shadow shelf, series Top-8 32-tap
//! elevation-aware Minimum-Phase MagLS HRTF FIR convolution, and 5-bus + FDN reverb accumulation.

use crate::assets::{
    fetch_asset_frame_stereo_cached, AssetRegistry, ImaAdpcmBlockCache, SampleSlab,
    MAX_AUDIO_ASSETS,
};
use crate::math::{clamp_f32, fast_exp};
use crate::reverb_limiter::{
    HouseholderFdnReverb8, LookaheadBrickwallLimiter, PriorityBusMixer5, NUM_MIX_BUSES,
};
use crate::simd::{sanitize_scalar, F32x4};
use crate::spatial::{
    compute_3d_spatial_targets, ListenerState, MagLsHrtfBank, HRTF_TAPS, HRTF_VEC4_BLOCKS,
    MAX_ITD_DELAY_SAMPLES,
};
use crate::svf::{SvfLowPassBatch4, DEFAULT_LOG2_CUTOFF_HZ};
use crate::AUDIO_QUANTUM_FRAMES;
use engine_abi::{
    is_flag_looping, is_flag_spatial_3d, unpack_bus_id, unpack_priority_tier,
    AudioAssetCommitPayload, AudioCommandPacket, AudioTelemetryLine, AUDIO_OP_COMMIT_ASSET,
    AUDIO_OP_NOP, AUDIO_OP_PLAY_VOICE, AUDIO_OP_SET_BUS_GAIN, AUDIO_OP_SET_LISTENER_POS,
    AUDIO_OP_SET_LISTENER_ROT, AUDIO_OP_STOP_VOICE, AUDIO_OP_UPDATE_VOICE_SPATIAL,
};

pub const PRIMARY_BATCHES: usize = 16; // 16 * 4 = 64 active voices
pub const SHADOW_BATCHES: usize = 2; // 2 * 4 = 8 steal-fade voices
pub const TOTAL_BATCHES: usize = PRIMARY_BATCHES + SHADOW_BATCHES; // 18 * 4 = 72 voice lanes
pub const MAX_PRIMARY_VOICES: usize = PRIMARY_BATCHES * 4;
pub const TOTAL_VOICE_LANES: usize = TOTAL_BATCHES * 4;

/// `0` denotes an unmapped `voice_id` so `voice_id_to_slot: [u8; 65_536]` resides in zeroed `.bss`!
/// Mapped primary slots `0..63` are stored as `(slot + 1) as u8` (`1..=64`).
const UNMAPPED_SLOT: u8 = 0;

const ITD_BUF_LEN: usize = 128; // Power of two >= 64 (max ITD) + 32 (HRTF taps) = 96
const ITD_BUF_MASK: usize = ITD_BUF_LEN - 1;

/// Default click-free voice-steal / stop micro-fade duration @ 48 kHz (`384 samples = 8.0 ms`).
const DEFAULT_STEAL_FADE_48K: f32 = 384.0;

/// Zero-input tail drain samples on one-shot EOF so SVF, ITD, and 32-tap HRTF ring out click-free.
const EOF_TAIL_DRAIN_SAMPLES: u16 = 64;

/// Maximum per-sample ITD delay slew rate (samples/sample) to suppress pitch-chirp artifacts on teleports.
const MAX_ITD_SLEW_PER_SAMPLE: f32 = 0.08;

/// Crossfade rate (`1 / 32` samples) for HRTF sector & Top-8 mask transitions.
const HRTF_XFADE_STEP: f32 = 1.0 / 32.0;

#[repr(C, align(64))]
pub struct VoiceBatch4 {
    pub active: [bool; 4],
    pub looping: [bool; 4],
    pub spatial_3d: [bool; 4],
    pub bus_id: [u8; 4],
    pub priority_tier: [u8; 4],
    pub hrtf_index: [u8; 4],
    pub prev_hrtf_index: [u8; 4],
    pub shadow_use_hrtf: [bool; 4],
    pub voice_handle: [u16; 4],
    pub asset_id: [u16; 4],
    pub eof_tail_remaining: [u16; 4],
    pub spawn_order: [u32; 4],

    // Split integer + fractional playback cursor prevents f32 precision degradation on long tracks
    pub frame_int: [u32; 4],
    pub frame_frac: [f32; 4],
    pub step_ratio: [f32; 4],

    // Spatial raw state (preserved across Listener moves so moving camera updates all 3D voices)
    pub pos_x: [f32; 4],
    pub pos_y: [f32; 4],
    pub pos_z: [f32; 4],
    pub base_gain: [f32; 4],
    pub obstruction: [f32; 4],
    pub occlusion: [f32; 4],
    pub reverb_send: [f32; 4],

    // Exponentially smoothed linear gains, head-shadow mix & micro-fade envelope
    pub gain_l_curr: [f32; 4],
    pub gain_l_target: [f32; 4],
    pub gain_r_curr: [f32; 4],
    pub gain_r_target: [f32; 4],
    pub rev_curr: [f32; 4],
    pub rev_target: [f32; 4],

    pub env_curr: [f32; 4],
    pub env_step: [f32; 4],
    pub stopping: [bool; 4],
    pub hrtf_wet: [f32; 4],
    pub hrtf_xfade: [f32; 4],

    // Woodworth ITD delay line + smoothed 1-pole cranial head-shadow states per lane
    pub delay_l_curr: [f32; 4],
    pub delay_l_target: [f32; 4],
    pub delay_r_curr: [f32; 4],
    pub delay_r_target: [f32; 4],
    pub shadow_mix_l_curr: [f32; 4],
    pub shadow_mix_l_target: [f32; 4],
    pub shadow_mix_r_curr: [f32; 4],
    pub shadow_mix_r_target: [f32; 4],
    pub shadow_lp_l: [f32; 4],
    pub shadow_lp_r: [f32; 4],
    pub itd_write_idx: [usize; 4],
    pub itd_ring: [[f32; ITD_BUF_LEN]; 4],

    // Per-lane O(1) decoded 64-frame IMA-ADPCM block cache
    pub adpcm_cache: [ImaAdpcmBlockCache; 4],

    // 4-wide SIMD Cytomic Trapezoidal SVF Low-Pass Filter
    pub svf: SvfLowPassBatch4,
}

impl VoiceBatch4 {
    /// Strictly all-zero `.bss` constructor (`0` non-zero static data bytes in `.wasm`).
    pub const fn zeroed() -> Self {
        Self {
            active: [false; 4],
            looping: [false; 4],
            spatial_3d: [false; 4],
            bus_id: [0; 4],
            priority_tier: [0; 4],
            hrtf_index: [0; 4],
            prev_hrtf_index: [0; 4],
            shadow_use_hrtf: [false; 4],
            voice_handle: [0; 4],
            asset_id: [0; 4],
            eof_tail_remaining: [0; 4],
            spawn_order: [0; 4],
            frame_int: [0; 4],
            frame_frac: [0.0; 4],
            step_ratio: [0.0; 4],
            pos_x: [0.0; 4],
            pos_y: [0.0; 4],
            pos_z: [0.0; 4],
            base_gain: [0.0; 4],
            obstruction: [0.0; 4],
            occlusion: [0.0; 4],
            reverb_send: [0.0; 4],
            gain_l_curr: [0.0; 4],
            gain_l_target: [0.0; 4],
            gain_r_curr: [0.0; 4],
            gain_r_target: [0.0; 4],
            rev_curr: [0.0; 4],
            rev_target: [0.0; 4],
            env_curr: [0.0; 4],
            env_step: [0.0; 4],
            stopping: [false; 4],
            hrtf_wet: [0.0; 4],
            hrtf_xfade: [0.0; 4],
            delay_l_curr: [0.0; 4],
            delay_l_target: [0.0; 4],
            delay_r_curr: [0.0; 4],
            delay_r_target: [0.0; 4],
            shadow_mix_l_curr: [0.0; 4],
            shadow_mix_l_target: [0.0; 4],
            shadow_mix_r_curr: [0.0; 4],
            shadow_mix_r_target: [0.0; 4],
            shadow_lp_l: [0.0; 4],
            shadow_lp_r: [0.0; 4],
            itd_write_idx: [0; 4],
            itd_ring: [[0.0; ITD_BUF_LEN]; 4],
            adpcm_cache: [ImaAdpcmBlockCache::zeroed(); 4],
            svf: SvfLowPassBatch4::zeroed(),
        }
    }

    pub fn clear_all(&mut self) {
        *self = Self::zeroed();
        self.svf = SvfLowPassBatch4::new_open();
    }
}

pub struct DspEngine {
    pub initialized: bool,
    pub sample_rate_hz: f32,
    pub inv_sample_rate: f32,
    pub max_svf_fc_hz: f32,
    pub svf_subquantum_beta: f32,
    pub head_shadow_alpha: f32,
    pub param_smooth_alpha: f32,
    pub default_steal_fade_samples: u32,
    pub attack_fade_samples: u32,

    pub listener: ListenerState,
    pub listener_dirty: bool,
    pub spawn_clock: u32,
    pub shadow_rr_cursor: usize,
    pub underrun_count: u32,
    pub stream_refill_mask: u32,

    /// O(1) direct map from `u16` `voice_id` -> `slot + 1` (`1..=64`; `0` = unmapped in `.bss`).
    pub voice_id_to_slot: [u8; 65_536],
    pub batches: [VoiceBatch4; TOTAL_BATCHES],
    pub hrtf_bank: MagLsHrtfBank,
    pub assets: AssetRegistry,
    pub mixer: PriorityBusMixer5,
    pub reverb: HouseholderFdnReverb8,
    pub limiter: LookaheadBrickwallLimiter,

    // Scratch quantum buffers (zero stack bloat inside Wasm `process()`)
    reverb_wet_l: [f32; AUDIO_QUANTUM_FRAMES],
    reverb_wet_r: [f32; AUDIO_QUANTUM_FRAMES],
    master_mix_l: [f32; AUDIO_QUANTUM_FRAMES],
    master_mix_r: [f32; AUDIO_QUANTUM_FRAMES],
}

impl DspEngine {
    /// Strictly all-zero `.bss` constructor (`SHT_NOBITS` — eliminates >70 KB of `.wasm` data segments).
    pub const fn zeroed() -> Self {
        Self {
            initialized: false,
            sample_rate_hz: 0.0,
            inv_sample_rate: 0.0,
            max_svf_fc_hz: 0.0,
            svf_subquantum_beta: 0.0,
            head_shadow_alpha: 0.0,
            param_smooth_alpha: 0.0,
            default_steal_fade_samples: 0,
            attack_fade_samples: 0,
            listener: ListenerState::zeroed(),
            listener_dirty: false,
            spawn_clock: 0,
            shadow_rr_cursor: 0,
            underrun_count: 0,
            stream_refill_mask: 0,
            voice_id_to_slot: [UNMAPPED_SLOT; 65_536],
            batches: [const { VoiceBatch4::zeroed() }; TOTAL_BATCHES],
            hrtf_bank: MagLsHrtfBank::zeroed(),
            assets: AssetRegistry::zeroed(),
            mixer: PriorityBusMixer5::zeroed(),
            reverb: HouseholderFdnReverb8::zeroed(),
            limiter: LookaheadBrickwallLimiter::zeroed(),
            reverb_wet_l: [0.0; AUDIO_QUANTUM_FRAMES],
            reverb_wet_r: [0.0; AUDIO_QUANTUM_FRAMES],
            master_mix_l: [0.0; AUDIO_QUANTUM_FRAMES],
            master_mix_r: [0.0; AUDIO_QUANTUM_FRAMES],
        }
    }

    pub fn init(&mut self, slab: &mut SampleSlab, sample_rate_hz: f32) {
        let sr = if sample_rate_hz.is_finite() && sample_rate_hz >= 22_050.0 {
            clamp_f32(sample_rate_hz, 22_050.0, 96_000.0)
        } else {
            48_000.0
        };
        self.initialized = true;
        self.sample_rate_hz = sr;
        self.inv_sample_rate = 1.0 / sr;
        self.max_svf_fc_hz = clamp_f32(0.44 * sr, 8_000.0, 20_400.0);
        // 16-sample sub-quantum log-frequency smoothing (`tau = 20 ms`): `1 - exp(-16 / (0.020 * sr))`
        self.svf_subquantum_beta = 1.0 - fast_exp(-16.0 / (0.020 * sr));
        // 1-pole cranial head-shadow LPF @ ~1800 Hz (`1 - exp(-2*pi*1800 / sr)`)
        self.head_shadow_alpha = 1.0 - fast_exp(-11_309.733 * self.inv_sample_rate);
        // Per-sample exponential smoother (`tau = 12 ms`) for gain_l/r, reverb send & head-shadow mix
        self.param_smooth_alpha = 1.0 - fast_exp(-1.0 / (0.012 * sr));
        self.default_steal_fade_samples =
            (((DEFAULT_STEAL_FADE_48K * (sr / 48_000.0)) + 0.5) as u32).clamp(128, 2048);
        self.attack_fade_samples = (((64.0 * (sr / 48_000.0)) + 0.5) as u32).clamp(16, 256);

        self.listener.reset();
        self.listener_dirty = false;
        self.spawn_clock = 0;
        self.shadow_rr_cursor = 0;
        self.underrun_count = 0;
        self.stream_refill_mask = 0;
        self.voice_id_to_slot.fill(UNMAPPED_SLOT);

        for batch in &mut self.batches {
            batch.clear_all();
        }

        self.hrtf_bank.init(sr);
        self.assets.reset();
        self.assets.init_procedural_bank(slab, sr);
        self.mixer.init(sr);
        self.reverb.init(sr);
        self.limiter.init(sr);
    }

    #[inline]
    pub fn commit_asset_direct(&mut self, asset_id: u32, meta: AudioAssetCommitPayload) -> bool {
        self.assets.commit_asset(asset_id, meta)
    }

    #[inline]
    pub fn record_underrun(&mut self, delta: u32) {
        self.underrun_count = self.underrun_count.saturating_add(delta);
    }

    /// Dispatches one 32-byte `AudioCommandPacket` (validated per *Rustonomicon* §2.3 — no enum UB).
    pub fn dispatch_command(&mut self, pkt: &AudioCommandPacket) {
        match pkt.opcode {
            AUDIO_OP_NOP => {}
            AUDIO_OP_SET_LISTENER_POS => {
                let v = unsafe { pkt.payload.voice };
                self.listener.set_pos(v.pos_xyz);
                self.listener_dirty = true;
            }
            AUDIO_OP_SET_LISTENER_ROT => {
                let r = unsafe { pkt.payload.rot };
                self.listener.set_rot_quat(r.quat_xyzw);
                self.listener_dirty = true;
            }
            AUDIO_OP_PLAY_VOICE => {
                self.handle_play_voice(pkt);
            }
            AUDIO_OP_UPDATE_VOICE_SPATIAL => {
                self.handle_update_voice_spatial(pkt);
            }
            AUDIO_OP_STOP_VOICE => {
                self.handle_stop_voice(pkt);
            }
            AUDIO_OP_SET_BUS_GAIN => {
                let v = unsafe { pkt.payload.voice };
                let bus_id = unpack_bus_id(pkt.bus_and_flags);
                let gain = (v.gain_unorm16 as f32) * (1.0 / 65535.0);
                self.mixer.set_bus_gain(bus_id, gain);
            }
            AUDIO_OP_COMMIT_ASSET => {
                let meta = unsafe { pkt.payload.asset_commit };
                self.assets.commit_asset(pkt.asset_or_tick, meta);
            }
            _ => {
                // Unknown raw u8 opcode safely ignored (zero UB).
            }
        }
    }

    fn handle_play_voice(&mut self, pkt: &AudioCommandPacket) {
        let asset_idx = pkt.asset_or_tick as usize;
        if asset_idx >= MAX_AUDIO_ASSETS || !self.assets.entries[asset_idx].ready {
            return;
        }
        let entry = self.assets.entries[asset_idx];
        let v = unsafe { pkt.payload.voice };

        let bus_id = unpack_bus_id(pkt.bus_and_flags).min((NUM_MIX_BUSES - 1) as u8);
        let priority_tier = unpack_priority_tier(pkt.bus_and_flags);
        let looping = is_flag_looping(pkt.bus_and_flags);
        let spatial_3d = is_flag_spatial_3d(pkt.bus_and_flags);

        // If `voice_id` is already playing in a primary slot, migrate that old instance into a
        // click-free `8.0 ms` shadow fade-out lane before re-triggering!
        let existing_encoded = self.voice_id_to_slot[pkt.voice_id as usize];
        let target_slot = if existing_encoded != UNMAPPED_SLOT {
            let slot = (existing_encoded - 1) as usize;
            self.migrate_primary_to_shadow_fade(slot);
            slot
        } else {
            match self.allocate_or_steal_slot(priority_tier) {
                Some(s) => s,
                None => return, // All 64 voices have strictly higher priority than incoming sound
            }
        };

        let bi = target_slot >> 2;
        let li = target_slot & 3;
        self.voice_id_to_slot[pkt.voice_id as usize] = (target_slot + 1) as u8;
        self.spawn_clock = self.spawn_clock.wrapping_add(1);

        let base_gain = (v.gain_unorm16 as f32) * (1.0 / 65535.0);
        let raw_pitch = if v.pitch_q8_8 == 0 {
            1.0
        } else {
            clamp_f32((v.pitch_q8_8 as f32) * (1.0 / 256.0), 0.125, 4.0)
        };
        let step_ratio = raw_pitch * ((entry.sample_rate_hz as f32) * self.inv_sample_rate);
        let obs = (v.obstruction_unorm16 as f32) * (1.0 / 65535.0);
        let occ = (v.occlusion_unorm16 as f32) * (1.0 / 65535.0);
        let rev = (v.reverb_send_unorm16 as f32) * (1.0 / 65535.0);

        let (gl, gr, grev, dl, dr, sml, smr, log2_fc, hrtf_idx) = if spatial_3d {
            let t = compute_3d_spatial_targets(
                &self.listener,
                v.pos_xyz,
                base_gain,
                obs,
                occ,
                rev,
                self.sample_rate_hz,
            );
            (
                t.gain_l,
                t.gain_r,
                t.reverb_gain,
                t.delay_l_samples,
                t.delay_r_samples,
                t.shadow_mix_l,
                t.shadow_mix_r,
                t.log2_fc_target,
                t.hrtf_index,
            )
        } else {
            // 2D / Non-diegetic / Hamasaki diffuse ambience bed: bypasses point-source panner
            (
                base_gain,
                base_gain,
                base_gain * rev,
                0.0,
                0.0,
                0.0,
                0.0,
                DEFAULT_LOG2_CUTOFF_HZ,
                24, // Level, Front
            )
        };

        let max_fc = self.max_svf_fc_hz;
        let inv_sr = self.inv_sample_rate;
        let batch = &mut self.batches[bi];
        batch.active[li] = true;
        batch.looping[li] = looping;
        batch.spatial_3d[li] = spatial_3d;
        batch.bus_id[li] = bus_id;
        batch.priority_tier[li] = priority_tier;
        batch.hrtf_index[li] = hrtf_idx;
        batch.prev_hrtf_index[li] = hrtf_idx;
        batch.shadow_use_hrtf[li] = false;
        batch.voice_handle[li] = pkt.voice_id;
        batch.asset_id[li] = asset_idx as u16;
        batch.eof_tail_remaining[li] = 0;
        batch.spawn_order[li] = self.spawn_clock;
        batch.frame_int[li] = 0;
        batch.frame_frac[li] = 0.0;
        batch.step_ratio[li] = step_ratio;

        batch.pos_x[li] = if v.pos_xyz[0].is_finite() {
            v.pos_xyz[0]
        } else {
            0.0
        };
        batch.pos_y[li] = if v.pos_xyz[1].is_finite() {
            v.pos_xyz[1]
        } else {
            0.0
        };
        batch.pos_z[li] = if v.pos_xyz[2].is_finite() {
            v.pos_xyz[2]
        } else {
            0.0
        };
        batch.base_gain[li] = base_gain;
        batch.obstruction[li] = obs;
        batch.occlusion[li] = occ;
        batch.reverb_send[li] = rev;

        // Snap initial gains & filter cutoff on fresh spawn, using micro-attack ramp to avoid DC click
        batch.gain_l_curr[li] = gl;
        batch.gain_l_target[li] = gl;
        batch.gain_r_curr[li] = gr;
        batch.gain_r_target[li] = gr;
        batch.rev_curr[li] = grev;
        batch.rev_target[li] = grev;

        let atk_samples = if v.fade_samples_u16 > 0 {
            (v.fade_samples_u16 as u32).max(16)
        } else {
            self.attack_fade_samples
        };
        batch.env_curr[li] = 0.0;
        batch.env_step[li] = 1.0 / (atk_samples as f32);
        batch.stopping[li] = false;
        batch.hrtf_wet[li] = 0.0;
        batch.hrtf_xfade[li] = 1.0;

        batch.delay_l_curr[li] = dl;
        batch.delay_l_target[li] = dl;
        batch.delay_r_curr[li] = dr;
        batch.delay_r_target[li] = dr;
        batch.shadow_mix_l_curr[li] = sml;
        batch.shadow_mix_l_target[li] = sml;
        batch.shadow_mix_r_curr[li] = smr;
        batch.shadow_mix_r_target[li] = smr;
        batch.shadow_lp_l[li] = 0.0;
        batch.shadow_lp_r[li] = 0.0;
        batch.itd_write_idx[li] = 0;
        batch.itd_ring[li].fill(0.0);
        batch.adpcm_cache[li].invalidate();
        batch.svf.reset_lane(li, log2_fc, inv_sr, max_fc);
    }

    fn handle_update_voice_spatial(&mut self, pkt: &AudioCommandPacket) {
        let encoded = self.voice_id_to_slot[pkt.voice_id as usize];
        if encoded == UNMAPPED_SLOT {
            return;
        }
        let s = (encoded - 1) as usize;
        let bi = s >> 2;
        let li = s & 3;
        let batch = &mut self.batches[bi];
        if !batch.active[li] {
            return;
        }

        let v = unsafe { pkt.payload.voice };
        let base_gain = (v.gain_unorm16 as f32) * (1.0 / 65535.0);
        let obs = (v.obstruction_unorm16 as f32) * (1.0 / 65535.0);
        let occ = (v.occlusion_unorm16 as f32) * (1.0 / 65535.0);
        let rev = (v.reverb_send_unorm16 as f32) * (1.0 / 65535.0);

        if v.pitch_q8_8 > 0 {
            let asset_sr = self.assets.entries[batch.asset_id[li] as usize].sample_rate_hz as f32;
            let raw_pitch = clamp_f32((v.pitch_q8_8 as f32) * (1.0 / 256.0), 0.125, 4.0);
            batch.step_ratio[li] = raw_pitch * (asset_sr * self.inv_sample_rate);
        }

        if v.pos_xyz[0].is_finite() && v.pos_xyz[1].is_finite() && v.pos_xyz[2].is_finite() {
            batch.pos_x[li] = v.pos_xyz[0];
            batch.pos_y[li] = v.pos_xyz[1];
            batch.pos_z[li] = v.pos_xyz[2];
        }
        batch.base_gain[li] = base_gain;
        batch.obstruction[li] = obs;
        batch.occlusion[li] = occ;
        batch.reverb_send[li] = rev;

        if batch.spatial_3d[li] {
            let pos = [batch.pos_x[li], batch.pos_y[li], batch.pos_z[li]];
            let t = compute_3d_spatial_targets(
                &self.listener,
                pos,
                base_gain,
                obs,
                occ,
                rev,
                self.sample_rate_hz,
            );
            batch.gain_l_target[li] = t.gain_l;
            batch.gain_r_target[li] = t.gain_r;
            batch.rev_target[li] = t.reverb_gain;
            batch.delay_l_target[li] = t.delay_l_samples;
            batch.delay_r_target[li] = t.delay_r_samples;
            batch.shadow_mix_l_target[li] = t.shadow_mix_l;
            batch.shadow_mix_r_target[li] = t.shadow_mix_r;
            batch.svf.log2_fc_target[li] = t.log2_fc_target;
            if t.hrtf_index != batch.hrtf_index[li] {
                batch.prev_hrtf_index[li] = batch.hrtf_index[li];
                batch.hrtf_index[li] = t.hrtf_index;
                batch.hrtf_xfade[li] = 0.0;
            }
        } else {
            batch.gain_l_target[li] = base_gain;
            batch.gain_r_target[li] = base_gain;
            batch.rev_target[li] = base_gain * rev;
        }
    }

    fn handle_stop_voice(&mut self, pkt: &AudioCommandPacket) {
        let encoded = self.voice_id_to_slot[pkt.voice_id as usize];
        if encoded == UNMAPPED_SLOT {
            return;
        }
        let s = (encoded - 1) as usize;
        let bi = s >> 2;
        let li = s & 3;
        let v = unsafe { pkt.payload.voice };
        let fade_samples = if v.fade_samples_u16 > 0 {
            v.fade_samples_u16 as u32
        } else {
            self.default_steal_fade_samples
        };
        let batch = &mut self.batches[bi];
        if batch.active[li] {
            let cur_env = batch.env_curr[li].max(1.0e-4);
            batch.stopping[li] = true;
            batch.env_step[li] = -cur_env / (fade_samples.max(16) as f32);
        }
        self.voice_id_to_slot[pkt.voice_id as usize] = UNMAPPED_SLOT;
    }

    /// Finds a free primary slot `0..63`, or evicts the lowest `(stopping, priority_tier, audibility, spawn_order)`
    /// voice into an `8.0 ms` shadow fade-out lane!
    fn allocate_or_steal_slot(&mut self, new_priority: u8) -> Option<usize> {
        for s in 0..MAX_PRIMARY_VOICES {
            if !self.batches[s >> 2].active[s & 3] {
                return Some(s);
            }
        }

        // All 64 primary slots active -> score candidates for click-free voice stealing.
        // Strictly prioritize already-stopping voices (even above priority tier!), then lowest
        // priority <= new_priority, then quietest, then oldest (wrapping u32 age compare).
        let mut best_slot: Option<usize> = None;
        let mut best_stopping = false;
        let mut best_pri = u8::MAX;
        let mut best_loud = f32::MAX;
        let mut best_age = 0u32;

        for cand in 0..MAX_PRIMARY_VOICES {
            let bi = cand >> 2;
            let li = cand & 3;
            let b = &self.batches[bi];
            let is_stopping = b.stopping[li];
            let pri = b.priority_tier[li];

            if !is_stopping && pri > new_priority {
                continue;
            }

            let loud = (b.gain_l_curr[li].abs() + b.gain_r_curr[li].abs()) * b.env_curr[li];
            let age = b.spawn_order[li];

            let better = if best_slot.is_none() {
                true
            } else if is_stopping != best_stopping {
                is_stopping
            } else if pri != best_pri {
                pri < best_pri
            } else if loud + 0.02 < best_loud {
                true
            } else if (loud - best_loud).abs() <= 0.02 {
                (age.wrapping_sub(best_age) as i32) < 0
            } else {
                false
            };

            if better {
                best_slot = Some(cand);
                best_stopping = is_stopping;
                best_pri = pri;
                best_loud = loud;
                best_age = age;
            }
        }

        if let Some(victim) = best_slot {
            let v_bi = victim >> 2;
            let v_li = victim & 3;
            let old_handle = self.batches[v_bi].voice_handle[v_li];
            if self.voice_id_to_slot[old_handle as usize] == (victim + 1) as u8 {
                self.voice_id_to_slot[old_handle as usize] = UNMAPPED_SLOT;
            }
            self.migrate_primary_to_shadow_fade(victim);
            Some(victim)
        } else {
            None
        }
    }

    /// Copies a live primary voice's cursor, SVF capacitor states (`ic1eq/ic2eq`), ITD ring,
    /// ADPCM block cache, and active HRTF state into one of the 8 shadow steal-fade slots (`64..71`)
    /// for a guaranteed `8.0 ms` (`self.default_steal_fade_samples`) click-free linear fade to `0.0`.
    fn migrate_primary_to_shadow_fade(&mut self, primary_slot: usize) {
        let p_bi = primary_slot >> 2;
        let p_li = primary_slot & 3;
        if !self.batches[p_bi].active[p_li] || self.batches[p_bi].env_curr[p_li] <= 1.0e-5 {
            self.batches[p_bi].active[p_li] = false;
            return;
        }

        // Pick an inactive shadow slot (`64..71`), or the quietest active shadow slot
        let mut chosen_shadow = 0usize;
        let mut min_env = f32::MAX;
        for k in 0..(SHADOW_BATCHES * 4) {
            let idx = (self.shadow_rr_cursor + k) & 7;
            let s_bi = PRIMARY_BATCHES + (idx >> 2);
            let s_li = idx & 3;
            if !self.batches[s_bi].active[s_li] {
                chosen_shadow = idx;
                break;
            }
            let e = self.batches[s_bi].env_curr[s_li];
            if e < min_env {
                min_env = e;
                chosen_shadow = idx;
            }
        }
        self.shadow_rr_cursor = (chosen_shadow + 1) & 7;

        let s_bi = PRIMARY_BATCHES + (chosen_shadow >> 2);
        let s_li = chosen_shadow & 3;

        // Always use the full 8.0 ms steal-fade duration (never truncated by an incoming attack fade!)
        let fade_len = self.default_steal_fade_samples.max(128);

        let cur_env = self.batches[p_bi].env_curr[p_li];
        let looping = self.batches[p_bi].looping[p_li];
        let spatial_3d = self.batches[p_bi].spatial_3d[p_li];
        let bus_id = self.batches[p_bi].bus_id[p_li];
        let hrtf_idx = self.batches[p_bi].hrtf_index[p_li];
        let prev_hrtf_idx = self.batches[p_bi].prev_hrtf_index[p_li];
        let hrtf_wet = self.batches[p_bi].hrtf_wet[p_li];
        let hrtf_xfade = self.batches[p_bi].hrtf_xfade[p_li];
        let asset_id = self.batches[p_bi].asset_id[p_li];
        let eof_tail = self.batches[p_bi].eof_tail_remaining[p_li];
        let frame_int = self.batches[p_bi].frame_int[p_li];
        let frame_frac = self.batches[p_bi].frame_frac[p_li];
        let step_ratio = self.batches[p_bi].step_ratio[p_li];
        let gl = self.batches[p_bi].gain_l_curr[p_li];
        let gr = self.batches[p_bi].gain_r_curr[p_li];
        let grev = self.batches[p_bi].rev_curr[p_li];
        let dl = self.batches[p_bi].delay_l_curr[p_li];
        let dr = self.batches[p_bi].delay_r_curr[p_li];
        let sml = self.batches[p_bi].shadow_mix_l_curr[p_li];
        let smr = self.batches[p_bi].shadow_mix_r_curr[p_li];
        let slpl = self.batches[p_bi].shadow_lp_l[p_li];
        let slpr = self.batches[p_bi].shadow_lp_r[p_li];
        let w_idx = self.batches[p_bi].itd_write_idx[p_li];
        let ring_copy = self.batches[p_bi].itd_ring[p_li];
        let adpcm_copy = self.batches[p_bi].adpcm_cache[p_li];
        let ic1 = self.batches[p_bi].svf.ic1eq[p_li];
        let ic2 = self.batches[p_bi].svf.ic2eq[p_li];
        let a1 = self.batches[p_bi].svf.a1[p_li];
        let a2 = self.batches[p_bi].svf.a2[p_li];
        let a3 = self.batches[p_bi].svf.a3[p_li];
        let lfc = self.batches[p_bi].svf.log2_fc_curr[p_li];

        let sb = &mut self.batches[s_bi];
        sb.active[s_li] = true;
        sb.looping[s_li] = looping;
        sb.spatial_3d[s_li] = spatial_3d;
        sb.bus_id[s_li] = bus_id;
        sb.priority_tier[s_li] = 0;
        sb.hrtf_index[s_li] = hrtf_idx;
        sb.prev_hrtf_index[s_li] = prev_hrtf_idx;
        sb.shadow_use_hrtf[s_li] = hrtf_wet > 0.01;
        sb.hrtf_wet[s_li] = hrtf_wet;
        sb.hrtf_xfade[s_li] = hrtf_xfade;
        sb.asset_id[s_li] = asset_id;
        sb.eof_tail_remaining[s_li] = eof_tail;
        sb.frame_int[s_li] = frame_int;
        sb.frame_frac[s_li] = frame_frac;
        sb.step_ratio[s_li] = step_ratio;
        sb.gain_l_curr[s_li] = gl;
        sb.gain_l_target[s_li] = gl;
        sb.gain_r_curr[s_li] = gr;
        sb.gain_r_target[s_li] = gr;
        sb.rev_curr[s_li] = grev;
        sb.rev_target[s_li] = grev;
        sb.env_curr[s_li] = cur_env;
        sb.env_step[s_li] = -cur_env / (fade_len as f32);
        sb.stopping[s_li] = true;
        sb.delay_l_curr[s_li] = dl;
        sb.delay_l_target[s_li] = dl;
        sb.delay_r_curr[s_li] = dr;
        sb.delay_r_target[s_li] = dr;
        sb.shadow_mix_l_curr[s_li] = sml;
        sb.shadow_mix_l_target[s_li] = sml;
        sb.shadow_mix_r_curr[s_li] = smr;
        sb.shadow_mix_r_target[s_li] = smr;
        sb.shadow_lp_l[s_li] = slpl;
        sb.shadow_lp_r[s_li] = slpr;
        sb.itd_write_idx[s_li] = w_idx;
        sb.itd_ring[s_li] = ring_copy;
        sb.adpcm_cache[s_li] = adpcm_copy;
        sb.svf.ic1eq[s_li] = ic1;
        sb.svf.ic2eq[s_li] = ic2;
        sb.svf.a1[s_li] = a1;
        sb.svf.a2[s_li] = a2;
        sb.svf.a3[s_li] = a3;
        sb.svf.log2_fc_curr[s_li] = lfc;
        sb.svf.log2_fc_target[s_li] = lfc;

        self.batches[p_bi].active[p_li] = false;
    }

    fn refresh_all_spatial_targets_for_listener(&mut self) {
        for bi in 0..PRIMARY_BATCHES {
            let batch = &mut self.batches[bi];
            for li in 0..4 {
                if batch.active[li] && batch.spatial_3d[li] {
                    let pos = [batch.pos_x[li], batch.pos_y[li], batch.pos_z[li]];
                    let t = compute_3d_spatial_targets(
                        &self.listener,
                        pos,
                        batch.base_gain[li],
                        batch.obstruction[li],
                        batch.occlusion[li],
                        batch.reverb_send[li],
                        self.sample_rate_hz,
                    );
                    batch.gain_l_target[li] = t.gain_l;
                    batch.gain_r_target[li] = t.gain_r;
                    batch.rev_target[li] = t.reverb_gain;
                    batch.delay_l_target[li] = t.delay_l_samples;
                    batch.delay_r_target[li] = t.delay_r_samples;
                    batch.shadow_mix_l_target[li] = t.shadow_mix_l;
                    batch.shadow_mix_r_target[li] = t.shadow_mix_r;
                    batch.svf.log2_fc_target[li] = t.log2_fc_target;
                    if t.hrtf_index != batch.hrtf_index[li] {
                        batch.prev_hrtf_index[li] = batch.hrtf_index[li];
                        batch.hrtf_index[li] = t.hrtf_index;
                        batch.hrtf_xfade[li] = 0.0;
                    }
                }
            }
        }
        self.listener_dirty = false;
    }

    /// Selects up to 8 highest-priority active 3D voices (`64-bit` mask over primary slots `0..63`)
    /// to receive 32-tap series Minimum-Phase MagLS HRTF FIR binaural convolution.
    fn select_top8_hrtf_mask(&self) -> u64 {
        let mut mask = 0u64;
        let mut chosen = 0usize;
        for tier in (0..=7u8).rev() {
            if chosen >= 8 {
                break;
            }
            for s in 0..MAX_PRIMARY_VOICES {
                if chosen >= 8 {
                    break;
                }
                let b = &self.batches[s >> 2];
                let li = s & 3;
                if b.active[li] && b.spatial_3d[li] && b.priority_tier[li] == tier {
                    mask |= 1u64 << s;
                    chosen += 1;
                }
            }
        }
        mask
    }

    /// Renders one 128-sample Web Audio quantum (`2.666 ms` @ 48 kHz) into `out_l` & `out_r`
    /// and updates `telemetry`. Zero heap allocations, zero system calls.
    pub fn process_quantum(
        &mut self,
        slab: &SampleSlab,
        inbox: &[AudioCommandPacket],
        out_l: &mut [f32; AUDIO_QUANTUM_FRAMES],
        out_r: &mut [f32; AUDIO_QUANTUM_FRAMES],
        telemetry: &AudioTelemetryLine,
    ) {
        if !self.initialized {
            out_l.fill(0.0);
            out_r.fill(0.0);
            return;
        }

        for pkt in inbox {
            self.dispatch_command(pkt);
        }

        if self.listener_dirty {
            self.refresh_all_spatial_targets_for_listener();
        }

        self.mixer.clear_buffers();
        self.stream_refill_mask = 0;

        let hrtf_mask = self.select_top8_hrtf_mask();

        for bi in 0..TOTAL_BATCHES {
            let any_active = self.batches[bi].active[0]
                || self.batches[bi].active[1]
                || self.batches[bi].active[2]
                || self.batches[bi].active[3];
            if any_active {
                self.render_voice_batch4(slab, bi, hrtf_mask);
            }
        }

        // Diffuse 8-line Householder FDN reverb -> 5-bus ducking/spectral-notch mixer -> 1.5ms 4x-ISP limiter
        self.reverb.process_quantum_128(
            &self.mixer.reverb_send,
            &mut self.reverb_wet_l,
            &mut self.reverb_wet_r,
        );
        self.mixer.mix_down_quantum(
            &self.reverb_wet_l,
            &self.reverb_wet_r,
            &mut self.master_mix_l,
            &mut self.master_mix_r,
        );
        let (peak_l, peak_r) =
            self.limiter
                .process_quantum_128(&self.master_mix_l, &self.master_mix_r, out_l, out_r);

        let active_count = self.count_active_primary_voices();
        telemetry.store_quantum_metrics(
            active_count,
            peak_l.to_bits(),
            peak_r.to_bits(),
            self.underrun_count,
            self.stream_refill_mask,
        );
    }

    #[inline]
    pub fn count_active_primary_voices(&self) -> u32 {
        let mut count = 0u32;
        for bi in 0..PRIMARY_BATCHES {
            let a = &self.batches[bi].active;
            count += (a[0] as u32) + (a[1] as u32) + (a[2] as u32) + (a[3] as u32);
        }
        count
    }

    fn render_voice_batch4(&mut self, slab: &SampleSlab, bi: usize, hrtf_mask: u64) {
        let batch = &mut self.batches[bi];
        let beta = self.svf_subquantum_beta;
        let inv_sr = self.inv_sample_rate;
        let max_fc = self.max_svf_fc_hz;
        let shadow_alpha = self.head_shadow_alpha;
        let smooth_alpha = self.param_smooth_alpha;

        let mut raw_mono_sub = [F32x4::splat(0.0); 16];
        let mut filtered_lanes = [[0.0f32; 16]; 4];
        let mut stereo_2d_l = [[0.0f32; 16]; 4];
        let mut stereo_2d_r = [[0.0f32; 16]; 4];

        for sub in 0..8 {
            let base_n = sub * 16;
            let mut lane_finished_at = [16usize; 4];

            // 1. Gather & 4-Point Catmull-Rom Cubic `pitch_q8_8` Resampling across 4 lanes for 16 samples
            for s in 0..16 {
                let mut lane_vals = [0.0f32; 4];
                for li in 0..4 {
                    if batch.active[li] && s < lane_finished_at[li] {
                        if batch.eof_tail_remaining[li] > 0 {
                            // Zero-input click-free tail drain for SVF / ITD / HRTF ring-out
                            batch.eof_tail_remaining[li] -= 1;
                            lane_vals[li] = 0.0;
                            if !batch.spatial_3d[li] {
                                stereo_2d_l[li][s] = 0.0;
                                stereo_2d_r[li][s] = 0.0;
                            }
                            if batch.eof_tail_remaining[li] == 0 {
                                lane_finished_at[li] = s + 1;
                            }
                            continue;
                        }

                        let entry = &self.assets.entries[batch.asset_id[li] as usize];
                        if entry.ready && entry.sample_frames > 0 {
                            let is_loop = batch.looping[li];
                            let end_limit = if is_loop && entry.loop_end_frame > 0 {
                                entry.loop_end_frame.min(entry.sample_frames)
                            } else {
                                entry.sample_frames
                            };
                            let start_limit = if is_loop && entry.loop_start_frame < end_limit {
                                entry.loop_start_frame
                            } else {
                                0
                            };

                            let f0 = batch.frame_int[li].min(end_limit.saturating_sub(1));
                            let frac = batch.frame_frac[li];
                            let step = batch.step_ratio[li];

                            let (sl, sr_val) = if frac <= 1.0e-5 && (step - 1.0).abs() <= 1.0e-5 {
                                fetch_asset_frame_stereo_cached(
                                    slab,
                                    entry,
                                    f0,
                                    &mut batch.adpcm_cache[li],
                                )
                            } else {
                                // 4-point Catmull-Rom cubic interpolation with exact sub-region loop wrap!
                                let span = end_limit.saturating_sub(start_limit).max(1);
                                let fm1 = if f0 > start_limit {
                                    f0 - 1
                                } else if is_loop {
                                    end_limit - 1
                                } else {
                                    f0
                                };
                                let f1 = if f0 + 1 < end_limit {
                                    f0 + 1
                                } else if is_loop {
                                    start_limit
                                } else {
                                    f0
                                };
                                let f2 = if f0 + 2 < end_limit {
                                    f0 + 2
                                } else if is_loop {
                                    start_limit + ((f0 + 2 - start_limit) % span)
                                } else {
                                    end_limit - 1
                                };

                                let cache = &mut batch.adpcm_cache[li];
                                let (l0, r0) =
                                    fetch_asset_frame_stereo_cached(slab, entry, fm1, cache);
                                let (l1, r1) =
                                    fetch_asset_frame_stereo_cached(slab, entry, f0, cache);
                                let (l2, r2) =
                                    fetch_asset_frame_stereo_cached(slab, entry, f1, cache);
                                let (l3, r3) =
                                    fetch_asset_frame_stereo_cached(slab, entry, f2, cache);
                                (
                                    catmull_rom(l0, l1, l2, l3, frac),
                                    catmull_rom(r0, r1, r2, r3, frac),
                                )
                            };

                            if batch.spatial_3d[li] {
                                lane_vals[li] = 0.5 * (sl + sr_val);
                            } else {
                                let clean_l = sanitize_scalar(sl);
                                let clean_r = sanitize_scalar(sr_val);
                                lane_vals[li] = 0.5 * (clean_l + clean_r);
                                stereo_2d_l[li][s] = clean_l;
                                stereo_2d_r[li][s] = clean_r;
                            }

                            // Streaming stem low-watermark telemetry (< 1.0s remaining)
                            if entry.stream_slot < 4
                                && entry.sample_frames.saturating_sub(f0) < entry.sample_rate_hz
                            {
                                self.stream_refill_mask |= 1u32 << entry.stream_slot;
                            }

                            // Advance split integer + fractional cursor
                            let next_frac = frac + step;
                            let adv = next_frac as u32;
                            batch.frame_frac[li] = next_frac - (adv as f32);
                            let mut next_int = f0.saturating_add(adv);
                            if next_int >= end_limit {
                                if is_loop {
                                    let span = end_limit.saturating_sub(start_limit).max(1);
                                    next_int = start_limit + ((next_int - start_limit) % span);
                                    batch.frame_int[li] = next_int;
                                } else {
                                    if entry.stream_slot < 4 {
                                        self.underrun_count = self.underrun_count.saturating_add(1);
                                    }
                                    // Enter click-free zero-input tail drain for 3D SVF/ITD/HRTF ring-out
                                    if batch.spatial_3d[li] {
                                        batch.eof_tail_remaining[li] = EOF_TAIL_DRAIN_SAMPLES;
                                    } else {
                                        lane_finished_at[li] = s + 1;
                                    }
                                }
                            } else {
                                batch.frame_int[li] = next_int;
                            }
                        } else {
                            lane_finished_at[li] = s;
                        }
                    } else if !batch.spatial_3d[li] {
                        stereo_2d_l[li][s] = 0.0;
                        stereo_2d_r[li][s] = 0.0;
                    }
                }
                raw_mono_sub[s] = F32x4::load_array(&lane_vals);
            }

            // 2. 4-Wide SIMD Cytomic Trapezoidal SVF Low-Pass + 16-Sample Subnormal/NaN/Inf Flush
            batch.svf.update_subquantum_coeffs(beta, inv_sr, max_fc);
            batch.svf.process_subquantum_16(&mut raw_mono_sub);

            // Transpose 4x16 once per sub-quantum so inner per-lane spatial loops avoid repeated SIMD spills
            for s in 0..16 {
                let vals = raw_mono_sub[s].to_array();
                filtered_lanes[0][s] = vals[0];
                filtered_lanes[1][s] = vals[1];
                filtered_lanes[2][s] = vals[2];
                filtered_lanes[3][s] = vals[3];
            }

            // 3. Spatialize (Series Woodworth ITD -> Optional Top-8 32-Tap Elevation MagLS HRTF ->
            //    Smoothed Cranial Head-Shadow ILD Shelf) and accumulate into 5 priority buses + FDN send!
            for li in 0..4 {
                if !batch.active[li] {
                    continue;
                }

                let global_slot = (bi << 2) + li;
                let want_hrtf = if global_slot < MAX_PRIMARY_VOICES {
                    ((hrtf_mask >> global_slot) & 1) != 0
                } else {
                    batch.shadow_use_hrtf[li]
                };
                let bus = (batch.bus_id[li] as usize).min(NUM_MIX_BUSES - 1);
                let is_3d = batch.spatial_3d[li];
                let hrtf_idx = batch.hrtf_index[li];
                let prev_hrtf_idx = batch.prev_hrtf_index[li];

                let gl_target = batch.gain_l_target[li];
                let gr_target = batch.gain_r_target[li];
                let rev_target = batch.rev_target[li];
                let dl_target = batch.delay_l_target[li];
                let dr_target = batch.delay_r_target[li];
                let sm_l_target = batch.shadow_mix_l_target[li];
                let sm_r_target = batch.shadow_mix_r_target[li];

                let mut gl = batch.gain_l_curr[li];
                let mut gr = batch.gain_r_curr[li];
                let mut grev = batch.rev_curr[li];
                let mut dl = batch.delay_l_curr[li];
                let mut dr = batch.delay_r_curr[li];
                let mut sm_l = batch.shadow_mix_l_curr[li];
                let mut sm_r = batch.shadow_mix_r_curr[li];
                let mut env = batch.env_curr[li];
                let env_step = batch.env_step[li];
                let mut hrtf_w = batch.hrtf_wet[li];
                let mut hrtf_xf = batch.hrtf_xfade[li];
                let mut sh_lp_l = batch.shadow_lp_l[li];
                let mut sh_lp_r = batch.shadow_lp_r[li];
                let mut w_idx = batch.itd_write_idx[li];

                // On brand-new spawn (`env == 0.0`), snap `hrtf_wet` to target immediately (zero click!)
                if env == 0.0 && env_step > 0.0 {
                    hrtf_w = if want_hrtf { 1.0 } else { 0.0 };
                }

                let stop_s = lane_finished_at[li];
                let mut deactivated = false;
                let mut hist_l = [[0.0f32; 4]; HRTF_VEC4_BLOCKS];
                let mut hist_r = [[0.0f32; 4]; HRTF_VEC4_BLOCKS];

                for s_idx in 0..16 {
                    if s_idx >= stop_s {
                        deactivated = true;
                        break;
                    }
                    let n = base_n + s_idx;

                    // Micro-attack / steal-fade envelope ramp
                    if env_step != 0.0 {
                        env += env_step;
                        if env_step > 0.0 && env >= 1.0 {
                            env = 1.0;
                            batch.env_step[li] = 0.0;
                        } else if env_step < 0.0 && env <= 0.0 {
                            env = 0.0;
                            deactivated = true;
                            break;
                        }
                    }

                    // Click-free exponential smoothing on gains, reverb send & cranial shadow mix
                    gl += smooth_alpha * (gl_target - gl);
                    gr += smooth_alpha * (gr_target - gr);
                    grev += smooth_alpha * (rev_target - grev);
                    sm_l += smooth_alpha * (sm_l_target - sm_l);
                    sm_r += smooth_alpha * (sm_r_target - sm_r);

                    // Slew-rate-limited Woodworth ITD delay modulation (`<= 0.08` samples/sample)
                    dl = clamp_f32(
                        dl + clamp_f32(
                            dl_target - dl,
                            -MAX_ITD_SLEW_PER_SAMPLE,
                            MAX_ITD_SLEW_PER_SAMPLE,
                        ),
                        0.0,
                        MAX_ITD_DELAY_SAMPLES,
                    );
                    dr = clamp_f32(
                        dr + clamp_f32(
                            dr_target - dr,
                            -MAX_ITD_SLEW_PER_SAMPLE,
                            MAX_ITD_SLEW_PER_SAMPLE,
                        ),
                        0.0,
                        MAX_ITD_DELAY_SAMPLES,
                    );

                    if is_3d {
                        let filt_sample = filtered_lanes[li][s_idx];
                        batch.itd_ring[li][w_idx] = filt_sample;

                        // Smooth Top-8 HRTF entry/exit crossfade (`0.0 <-> 1.0` over 32 samples)
                        if want_hrtf && hrtf_w < 1.0 {
                            hrtf_w = (hrtf_w + HRTF_XFADE_STEP).min(1.0);
                        } else if !want_hrtf && hrtf_w > 0.0 {
                            hrtf_w = (hrtf_w - HRTF_XFADE_STEP).max(0.0);
                        }

                        // Series pipeline: Woodworth ITD delay -> Optional Minimum-Phase MagLS HRIR ->
                        // Cranial 1-pole head-shadow ILD shelf (ZERO parallel `t=0` pre-echo!)
                        let (post_hrtf_l, post_hrtf_r) = if hrtf_w > 0.001 {
                            gather_delayed_hrtf_history(
                                &batch.itd_ring[li],
                                w_idx,
                                dl,
                                &mut hist_l,
                            );
                            gather_delayed_hrtf_history(
                                &batch.itd_ring[li],
                                w_idx,
                                dr,
                                &mut hist_r,
                            );

                            let mut hl = self.hrtf_bank.convolve_ear(hrtf_idx, 0, &hist_l);
                            let mut hr = self.hrtf_bank.convolve_ear(hrtf_idx, 1, &hist_r);

                            // Smooth 32-sample crossfade across azimuth/elevation sector switches
                            if hrtf_xf < 1.0 {
                                let prev_l = self.hrtf_bank.convolve_ear(prev_hrtf_idx, 0, &hist_l);
                                let prev_r = self.hrtf_bank.convolve_ear(prev_hrtf_idx, 1, &hist_r);
                                hl = prev_l + hrtf_xf * (hl - prev_l);
                                hr = prev_r + hrtf_xf * (hr - prev_r);
                                hrtf_xf = (hrtf_xf + HRTF_XFADE_STEP).min(1.0);
                            }

                            if hrtf_w >= 0.999 {
                                (hl, hr)
                            } else {
                                let raw_l = read_fractional_itd(&batch.itd_ring[li], w_idx, dl);
                                let raw_r = read_fractional_itd(&batch.itd_ring[li], w_idx, dr);
                                (raw_l + hrtf_w * (hl - raw_l), raw_r + hrtf_w * (hr - raw_r))
                            }
                        } else {
                            hrtf_xf = 1.0;
                            (
                                read_fractional_itd(&batch.itd_ring[li], w_idx, dl),
                                read_fractional_itd(&batch.itd_ring[li], w_idx, dr),
                            )
                        };

                        // Cranial 1-pole head-shadow ILD shelf (> 1.5 kHz attenuation on contralateral ear)
                        sh_lp_l += shadow_alpha * (post_hrtf_l - sh_lp_l);
                        sh_lp_r += shadow_alpha * (post_hrtf_r - sh_lp_r);
                        let ear_l = post_hrtf_l * (1.0 - sm_l) + sh_lp_l * sm_l;
                        let ear_r = post_hrtf_r * (1.0 - sm_r) + sh_lp_r * sm_r;

                        w_idx = (w_idx + 1) & ITD_BUF_MASK;

                        self.mixer.bus_l[bus][n] += ear_l * (gl * env);
                        self.mixer.bus_r[bus][n] += ear_r * (gr * env);
                        self.mixer.reverb_send[n] += filt_sample * (grev * env);
                    } else {
                        // Non-panned 2D / Hamasaki decorrelated stereo bed (already sanitized)
                        let sl = stereo_2d_l[li][s_idx];
                        let sr_v = stereo_2d_r[li][s_idx];
                        self.mixer.bus_l[bus][n] += sl * (gl * env);
                        self.mixer.bus_r[bus][n] += sr_v * (gr * env);
                        self.mixer.reverb_send[n] += 0.5 * (sl + sr_v) * (grev * env);
                    }
                }

                // 16-sample subnormal/NaN/Inf flush on 1-pole head-shadow states
                batch.shadow_lp_l[li] = sanitize_scalar(sh_lp_l);
                batch.shadow_lp_r[li] = sanitize_scalar(sh_lp_r);
                batch.gain_l_curr[li] = gl;
                batch.gain_r_curr[li] = gr;
                batch.rev_curr[li] = grev;
                batch.delay_l_curr[li] = dl;
                batch.delay_r_curr[li] = dr;
                batch.shadow_mix_l_curr[li] = sm_l;
                batch.shadow_mix_r_curr[li] = sm_r;
                batch.env_curr[li] = env;
                batch.hrtf_wet[li] = hrtf_w;
                batch.hrtf_xfade[li] = hrtf_xf;
                batch.itd_write_idx[li] = w_idx;

                if deactivated {
                    batch.active[li] = false;
                    batch.stopping[li] = false;
                    batch.shadow_use_hrtf[li] = false;
                    batch.eof_tail_remaining[li] = 0;
                    batch.env_curr[li] = 0.0;
                    batch.env_step[li] = 0.0;
                    batch.hrtf_wet[li] = 0.0;
                    if bi < PRIMARY_BATCHES {
                        let h = batch.voice_handle[li] as usize;
                        if self.voice_id_to_slot[h] == ((bi << 2) + li + 1) as u8 {
                            self.voice_id_to_slot[h] = UNMAPPED_SLOT;
                        }
                    }
                }
            }
        }
    }
}

/// 4-point Catmull-Rom cubic Hermite interpolation at `t in [0, 1)`.
#[inline(always)]
fn catmull_rom(y0: f32, y1: f32, y2: f32, y3: f32, t: f32) -> f32 {
    let c0 = y1;
    let c1 = 0.5 * (y2 - y0);
    let c2 = y0 - 2.5 * y1 + 2.0 * y2 - 0.5 * y3;
    let c3 = 0.5 * (y3 - y0) + 1.5 * (y1 - y2);
    ((c3 * t + c2) * t + c1) * t + c0
}

#[inline(always)]
fn read_fractional_itd(ring: &[f32; ITD_BUF_LEN], write_idx: usize, delay_samples: f32) -> f32 {
    let d_int = delay_samples as usize;
    let frac = delay_samples - (d_int as f32);
    let idx0 = (write_idx + ITD_BUF_LEN - d_int) & ITD_BUF_MASK;
    let idx1 = (idx0 + ITD_BUF_LEN - 1) & ITD_BUF_MASK;
    let s0 = ring[idx0];
    let s1 = ring[idx1];
    s0 + frac * (s1 - s0)
}

/// Gathers 32 oldest->newest ITD-delayed samples (`x[n - delay - 31] .. x[n - delay]`) from `ring`
/// with only 33 loads so minimum-phase MagLS HRIR convolution runs strictly **in series** with ITD!
#[inline(always)]
fn gather_delayed_hrtf_history(
    ring: &[f32; ITD_BUF_LEN],
    w_idx: usize,
    delay_samples: f32,
    hist: &mut [[f32; 4]; HRTF_VEC4_BLOCKS],
) {
    let d_int = delay_samples as usize;
    let frac = delay_samples - (d_int as f32);
    let newest_idx = (w_idx + ITD_BUF_LEN - d_int) & ITD_BUF_MASK;
    if frac <= 1.0e-5 {
        for t in 0..HRTF_TAPS {
            let r_i = (newest_idx + ITD_BUF_LEN - (HRTF_TAPS - 1 - t)) & ITD_BUF_MASK;
            hist[t >> 2][t & 3] = ring[r_i];
        }
    } else {
        let mut older = ring[(newest_idx + ITD_BUF_LEN - HRTF_TAPS) & ITD_BUF_MASK];
        for t in 0..HRTF_TAPS {
            let cur_i = (newest_idx + ITD_BUF_LEN - (HRTF_TAPS - 1 - t)) & ITD_BUF_MASK;
            let cur = ring[cur_i];
            hist[t >> 2][t & 3] = cur + frac * (older - cur);
            older = cur;
        }
    }
}
