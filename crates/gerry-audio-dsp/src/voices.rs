//! `16 + 2` `F32x4` `simd128` SoA Voice Engine (`64` Active Voices + `8` Click-Free `8.0 ms`
//! Shadow Steal-Fade Lanes) (`voices.rs`).
//!
//! Processes 8 sub-quanta of 16 samples per 128-sample Web Audio quantum (`8_000..=192_000 Hz`),
//! executing mono-first 4-point Catmull-Rom cubic `pitch_q4_12` resampling (with Hann-weighted
//! multi-tap source-domain pre-decimation up to 24 taps when `step_ratio > 1.05` for both 3D & 2D
//! voices), $O(1)$ 2-slot block-cached IMA-ADPCM decoding, dirty-gated 4-wide Cytomic SVF occlusion
//! filtering, zero-subnormal smoother flushing, unified 4-point cubic Lagrange FIR Woodworth ITD +
//! Duplex-Theory ILD + cranial head-shadow shelf, audibility-ranked Top-8 continuous $C^1$ direct
//! $O(1)$ 3-biquad minimum-phase Cytomic HRIR filtering, pre-SVF Obstruction / sample-accurate
//! post-fader & ducked reverb send, and 5-bus + Master + FDN + ITU-R BS.1770-4 Annex 2 adaptive
//! (`4×`/`2×`/`1×`) true-peak brickwall limiter mixdown.

use crate::assets::{
    fetch_asset_frame_mono_cached, fetch_asset_frame_stereo_cached, AssetEntry, AssetRegistry,
    ImaAdpcmBlockCache, SampleSlab, DSP_SLAB_CAPACITY_BYTES, MAX_AUDIO_ASSETS,
};
use crate::math::{clamp_f32, fast_exp, fast_sqrt};
use crate::reverb_limiter::{
    HouseholderFdnReverb8, LookaheadBrickwallLimiter, PriorityBusMixer5, NUM_MIX_BUSES,
};
use crate::simd::{sanitize_scalar, F32x4};
use crate::spatial::{
    compute_3d_spatial_targets_with_distance, compute_cone_gain, compute_doppler_pitch,
    DistanceParams, HrtfBiquadVoiceState, HrtfEarTarget, ListenerState, MagLsHrtfBank,
    MAX_ITD_DELAY_SAMPLES,
};
use crate::svf::{SvfLowPassBatch4, DEFAULT_LOG2_CUTOFF_HZ};
use crate::AUDIO_QUANTUM_FRAMES;
use gerry_abi::{
    is_flag_looping, is_flag_spatial_3d, unpack_bus_id, unpack_gain_q2_14, unpack_pitch_q4_12,
    unpack_priority_tier, AudioAssetCommitPayload, AudioCommandPacket, AudioParamPayload,
    AudioTelemetryLine, AudioVoiceExtPayload, AUDIO_FMT_PCM_F32, AUDIO_OP_COMMIT_ASSET,
    AUDIO_OP_NOP, AUDIO_OP_PLAY_VOICE, AUDIO_OP_SET_BUS_GAIN, AUDIO_OP_SET_LISTENER_POS,
    AUDIO_OP_SET_LISTENER_ROT, AUDIO_OP_SET_PARAM, AUDIO_OP_SET_VOICE_EXT, AUDIO_OP_STOP_VOICE,
    AUDIO_OP_UPDATE_VOICE_SPATIAL, AUDIO_PARAM_BUS_LPF_AMBIENCE, AUDIO_PARAM_BUS_LPF_HZ_BASE,
    AUDIO_PARAM_DIST_MAX_M, AUDIO_PARAM_DIST_MODEL, AUDIO_PARAM_DIST_REF_M,
    AUDIO_PARAM_DIST_ROLLOFF, AUDIO_PARAM_DUCK_ATTACK_MS, AUDIO_PARAM_DUCK_CARVE_DB,
    AUDIO_PARAM_DUCK_DEPTH_DB, AUDIO_PARAM_DUCK_RELEASE_MS, AUDIO_PARAM_REVERB_DAMPING,
    AUDIO_PARAM_REVERB_PRE_DELAY_MS, AUDIO_PARAM_REVERB_RETURN_GAIN, AUDIO_PARAM_REVERB_RT60_DC,
    AUDIO_PARAM_REVERB_RT60_HF, AUDIO_REVERB_PRESET_LARGE_CATHEDRAL,
    AUDIO_REVERB_PRESET_MEDIUM_HALL, AUDIO_REVERB_PRESET_OUTDOOR_SLAP,
    AUDIO_REVERB_PRESET_SMALL_ROOM, AUDIO_VOICE_ENDED_RING_CAPACITY, AUDIO_VOICE_ENDED_RING_MASK,
    AUDIO_VOICE_EXT_FLAG_CONE, AUDIO_VOICE_EXT_FLAG_DOPPLER, AUDIO_VOICE_EXT_FLAG_LISTENER_VEL,
    AUDIO_VOICE_EXT_FLAG_REVERB_PRESET, AUDIO_VOICE_EXT_FLAG_START_OFFSET,
};

pub const PRIMARY_BATCHES: usize = 16; // 16 * 4 = 64 active voices
pub const SHADOW_BATCHES: usize = 2; // 2 * 4 = 8 steal-fade voices
pub const TOTAL_BATCHES: usize = PRIMARY_BATCHES + SHADOW_BATCHES; // 18 * 4 = 72 voice lanes
pub const MAX_PRIMARY_VOICES: usize = PRIMARY_BATCHES * 4;
pub const TOTAL_VOICE_LANES: usize = TOTAL_BATCHES * 4;

/// `0` denotes an unmapped `voice_id` so `voice_id_to_slot: [u8; 65_536]` resides in zeroed `.bss`!
/// Mapped primary slots `0..63` are stored as `(slot + 1) as u8` (`1..=64`).
const UNMAPPED_SLOT: u8 = 0;

/// Power-of-two ITD ring length (`256` covers `128` max ITD @ 192 kHz + 4-point cubic margin).
/// Mirrored to `ITD_RING_MIRRORED_LEN = 512` floats so cubic Lagrange reads never wrap!
const ITD_BUF_LEN: usize = 256;
const ITD_BUF_MASK: usize = ITD_BUF_LEN - 1;
const ITD_RING_MIRRORED_LEN: usize = ITD_BUF_LEN * 2;

/// Common integer base delay (`1.0` sample on both L & R ears) for centered 4-point cubic Lagrange
/// FIR fractional ITD (`u[n - d_int + 1 ..= u[n - d_int - 2]`, zero recursive state, zero click!).
const CUBIC_ITD_BASE_DELAY: f32 = 1.0;

/// Maximum streaming slot index (`0..=31` matching 32-bit `stream_refill_mask`).
const MAX_STREAM_SLOTS: u8 = 32;

/// Default click-free voice-steal / stop micro-fade duration @ 48 kHz (`384 samples = 8.0 ms`).
const DEFAULT_STEAL_FADE_48K: f32 = 384.0;

/// Maximum per-sample ITD delay slew rate (samples/sample) suppressing Doppler pitch-chirp artifacts.
const MAX_ITD_SLEW_PER_SAMPLE: f32 = 0.02;

#[inline(always)]
fn snap_and_sanitize(curr: f32, target: f32) -> f32 {
    if (target - curr).abs() < 1.0e-7 {
        target
    } else {
        sanitize_scalar(curr)
    }
}

#[repr(C, align(64))]
pub struct VoiceBatch4 {
    pub active: [bool; 4],
    pub looping: [bool; 4],
    pub has_looped: [bool; 4],
    pub spatial_3d: [bool; 4],
    pub bus_id: [u8; 4],
    pub priority_tier: [u8; 4],
    pub shadow_use_hrtf: [bool; 4],
    pub voice_handle: [u16; 4],
    pub asset_id: [u16; 4],
    pub eof_tail_remaining: [u16; 4],
    pub eof_extra_drain_budget: [u16; 4],
    pub spawn_order: [u32; 4],

    // Split integer + fractional playback cursor prevents f32 precision degradation on long tracks
    pub frame_int: [u32; 4],
    pub frame_frac: [f32; 4],
    pub step_ratio: [f32; 4],
    pub base_pitch: [f32; 4],

    // Spatial raw state (preserved across Listener moves so moving camera updates all 3D voices)
    pub pos_x: [f32; 4],
    pub pos_y: [f32; 4],
    pub pos_z: [f32; 4],
    pub vel_xyz: [[f32; 3]; 4],
    pub has_doppler: [bool; 4],
    pub cone_enabled: [bool; 4],
    pub cone_dir: [[f32; 3]; 4],
    pub cone_inner_cos: [f32; 4],
    pub cone_outer_cos: [f32; 4],
    pub cone_outer_gain: [f32; 4],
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

    // Woodworth ITD delay line (4-point cubic Lagrange FIR) + smoothed 1-pole cranial head-shadow states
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
    pub itd_ring: [[f32; ITD_RING_MIRRORED_LEN]; 4],

    // Per-lane continuous C^1 3-biquad minimum-phase Cytomic HRIR targets & filter state (Top-8 active)
    pub hrtf_target: [[HrtfEarTarget; 2]; 4],
    pub hrtf_state: [HrtfBiquadVoiceState; 4],

    // Per-lane O(1) 2-slot LRU decoded 64-frame IMA-ADPCM block cache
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
            has_looped: [false; 4],
            spatial_3d: [false; 4],
            bus_id: [0; 4],
            priority_tier: [0; 4],
            shadow_use_hrtf: [false; 4],
            voice_handle: [0; 4],
            asset_id: [0; 4],
            eof_tail_remaining: [0; 4],
            eof_extra_drain_budget: [0; 4],
            spawn_order: [0; 4],
            frame_int: [0; 4],
            frame_frac: [0.0; 4],
            step_ratio: [0.0; 4],
            base_pitch: [0.0; 4],
            pos_x: [0.0; 4],
            pos_y: [0.0; 4],
            pos_z: [0.0; 4],
            vel_xyz: [[0.0; 3]; 4],
            has_doppler: [false; 4],
            cone_enabled: [false; 4],
            cone_dir: [[0.0; 3]; 4],
            cone_inner_cos: [0.0; 4],
            cone_outer_cos: [0.0; 4],
            cone_outer_gain: [0.0; 4],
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
            itd_ring: [[0.0; ITD_RING_MIRRORED_LEN]; 4],
            hrtf_target: [[HrtfEarTarget::zeroed(); 2]; 4],
            hrtf_state: [HrtfBiquadVoiceState::zeroed(); 4],
            adpcm_cache: [ImaAdpcmBlockCache::zeroed(); 4],
            svf: SvfLowPassBatch4::zeroed(),
        }
    }

    /// Clears all fields strictly in place (avoids allocating a multi-KiB temporary on the Wasm stack).
    pub fn clear_all(&mut self, max_svf_fc_hz: f32) {
        self.active.fill(false);
        self.looping.fill(false);
        self.has_looped.fill(false);
        self.spatial_3d.fill(false);
        self.bus_id.fill(0);
        self.priority_tier.fill(0);
        self.shadow_use_hrtf.fill(false);
        self.voice_handle.fill(0);
        self.asset_id.fill(0);
        self.eof_tail_remaining.fill(0);
        self.eof_extra_drain_budget.fill(0);
        self.spawn_order.fill(0);
        self.frame_int.fill(0);
        self.frame_frac.fill(0.0);
        self.step_ratio.fill(0.0);
        self.base_pitch.fill(0.0);
        self.pos_x.fill(0.0);
        self.pos_y.fill(0.0);
        self.pos_z.fill(0.0);
        self.vel_xyz.fill([0.0; 3]);
        self.has_doppler.fill(false);
        self.cone_enabled.fill(false);
        self.cone_dir.fill([0.0, 0.0, -1.0]);
        self.cone_inner_cos.fill(1.0);
        self.cone_outer_cos.fill(-1.0);
        self.cone_outer_gain.fill(1.0);
        self.base_gain.fill(0.0);
        self.obstruction.fill(0.0);
        self.occlusion.fill(0.0);
        self.reverb_send.fill(0.0);
        self.gain_l_curr.fill(0.0);
        self.gain_l_target.fill(0.0);
        self.gain_r_curr.fill(0.0);
        self.gain_r_target.fill(0.0);
        self.rev_curr.fill(0.0);
        self.rev_target.fill(0.0);
        self.env_curr.fill(0.0);
        self.env_step.fill(0.0);
        self.stopping.fill(false);
        self.hrtf_wet.fill(0.0);
        self.delay_l_curr.fill(0.0);
        self.delay_l_target.fill(0.0);
        self.delay_r_curr.fill(0.0);
        self.delay_r_target.fill(0.0);
        self.shadow_mix_l_curr.fill(0.0);
        self.shadow_mix_l_target.fill(0.0);
        self.shadow_mix_r_curr.fill(0.0);
        self.shadow_mix_r_target.fill(0.0);
        self.shadow_lp_l.fill(0.0);
        self.shadow_lp_r.fill(0.0);
        self.itd_write_idx.fill(0);
        for ring in &mut self.itd_ring {
            ring.fill(0.0);
        }
        for ht in &mut self.hrtf_target {
            *ht = [HrtfEarTarget::zeroed(); 2];
        }
        for hs in &mut self.hrtf_state {
            hs.reset_zero();
        }
        for cache in &mut self.adpcm_cache {
            cache.invalidate();
        }
        self.svf.reset_all_open_for_max_fc(max_svf_fc_hz);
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
    pub hrtf_xfade_step: f32,
    pub hrtf_biquad_beta: f32,
    pub eof_tail_drain_samples: u16,
    pub eof_max_extra_drain_samples: u16,
    pub default_steal_fade_samples: u32,
    pub attack_fade_samples: u32,

    pub listener: ListenerState,
    pub listener_dirty: bool,
    pub distance_params: DistanceParams,
    pub prev_hrtf_mask: u64,
    pub spawn_clock: u32,
    pub shadow_rr_cursor: usize,
    pub underrun_count: u32,
    pub stream_refill_mask: u32,
    pub voice_ended_seq: u32,
    pub last_ended_voice_id: u32,
    pub stolen_voices_count: u32,
    pub overrun_count: u32,
    pub dsp_dropped_packets: u32,
    synced_voice_ended_seq: u32,
    voice_ended_ring_staging: [u16; AUDIO_VOICE_ENDED_RING_CAPACITY],

    /// O(1) direct map from `u16` `voice_id` -> `slot + 1` (`1..=64`; `0` = unmapped in `.bss`).
    pub voice_id_to_slot: [u8; 65_536],
    pub batches: [VoiceBatch4; TOTAL_BATCHES],
    pub hrtf_bank: MagLsHrtfBank,
    pub assets: AssetRegistry,
    pub mixer: PriorityBusMixer5,
    pub reverb: HouseholderFdnReverb8,
    pub limiter: LookaheadBrickwallLimiter,

    // Scratch quantum buffers (zero stack bloat inside Wasm `process()`)
    dry_mix_l: [f32; AUDIO_QUANTUM_FRAMES],
    dry_mix_r: [f32; AUDIO_QUANTUM_FRAMES],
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
            hrtf_xfade_step: 0.0,
            hrtf_biquad_beta: 0.0,
            eof_tail_drain_samples: 0,
            eof_max_extra_drain_samples: 0,
            default_steal_fade_samples: 0,
            attack_fade_samples: 0,
            listener: ListenerState::zeroed(),
            listener_dirty: false,
            distance_params: DistanceParams::zeroed(),
            prev_hrtf_mask: 0,
            spawn_clock: 0,
            shadow_rr_cursor: 0,
            underrun_count: 0,
            stream_refill_mask: 0,
            voice_ended_seq: 0,
            last_ended_voice_id: 0,
            stolen_voices_count: 0,
            overrun_count: 0,
            dsp_dropped_packets: 0,
            synced_voice_ended_seq: 0,
            voice_ended_ring_staging: [0; AUDIO_VOICE_ENDED_RING_CAPACITY],
            voice_id_to_slot: [UNMAPPED_SLOT; 65_536],
            batches: [const { VoiceBatch4::zeroed() }; TOTAL_BATCHES],
            hrtf_bank: MagLsHrtfBank::zeroed(),
            assets: AssetRegistry::zeroed(),
            mixer: PriorityBusMixer5::zeroed(),
            reverb: HouseholderFdnReverb8::zeroed(),
            limiter: LookaheadBrickwallLimiter::zeroed(),
            dry_mix_l: [0.0; AUDIO_QUANTUM_FRAMES],
            dry_mix_r: [0.0; AUDIO_QUANTUM_FRAMES],
            reverb_wet_l: [0.0; AUDIO_QUANTUM_FRAMES],
            reverb_wet_r: [0.0; AUDIO_QUANTUM_FRAMES],
            master_mix_l: [0.0; AUDIO_QUANTUM_FRAMES],
            master_mix_r: [0.0; AUDIO_QUANTUM_FRAMES],
        }
    }

    #[cfg_attr(not(feature = "procedural-bank"), allow(unused_variables))]
    pub fn init(&mut self, slab: &mut SampleSlab, sample_rate_hz: f32) {
        let sr = if sample_rate_hz.is_finite() && sample_rate_hz > 0.0 {
            clamp_f32(sample_rate_hz, 8_000.0, 192_000.0)
        } else {
            48_000.0
        };
        self.initialized = true;
        self.sample_rate_hz = sr;
        self.inv_sample_rate = 1.0 / sr;
        self.max_svf_fc_hz = clamp_f32(0.44 * sr, 2_000.0, 20_400.0);
        // 16-sample sub-quantum log-frequency smoothing (`tau = 20 ms`): `1 - exp(-16 / (0.020 * sr))`
        self.svf_subquantum_beta = 1.0 - fast_exp(-16.0 / (0.020 * sr));
        // 1-pole cranial head-shadow LPF @ ~1500 Hz (`1 - exp(-2*pi*1500 / sr)`)
        let shadow_fc = (1_500.0f32).min(0.42 * sr);
        self.head_shadow_alpha =
            1.0 - fast_exp(-core::f32::consts::TAU * shadow_fc * self.inv_sample_rate);
        // Per-sample exponential smoother (`tau = 12 ms`) for gain_l/r, reverb send & head-shadow mix
        self.param_smooth_alpha = 1.0 - fast_exp(-1.0 / (0.012 * sr));
        // Sample-rate-scaled ~3.0 ms Top-8 HRTF entry/exit crossfade rate
        self.hrtf_xfade_step = clamp_f32(1.0 / (0.003 * sr), 1.0 / 1024.0, 1.0 / 16.0);
        // 16-sample sub-quantum 3-biquad Cytomic HRIR direction slew (`tau = 8 ms`)
        self.hrtf_biquad_beta = 1.0 - fast_exp(-16.0 / (0.008 * sr));
        // Click-free zero-input EOF tail drain covering max Woodworth ITD (0.66 ms) + SVF/HRIR decay (2.0 ms) + 32
        let ceil_f32 = |x: f32| -> f32 {
            let t = x as u32 as f32;
            if x > t {
                t + 1.0
            } else {
                t
            }
        };
        self.eof_tail_drain_samples = clamp_f32(
            ceil_f32(0.000_66 * sr) + ceil_f32(0.002 * sr) + 32.0,
            48.0,
            512.0,
        ) as u16;
        // Additional occluded 3D SVF/HRIR decay drain budget (up to 10 ms total, capped at 1536 samples)
        // engaged dynamically only while filter state energy >= 1e-4 (`250 Hz` Butterworth `-60 dB` = ~6.2 ms).
        let max_total_drain = clamp_f32(ceil_f32(0.010 * sr), 64.0, 1536.0) as u16;
        self.eof_max_extra_drain_samples =
            max_total_drain.saturating_sub(self.eof_tail_drain_samples);
        self.default_steal_fade_samples =
            (((DEFAULT_STEAL_FADE_48K * (sr / 48_000.0)) + 0.5) as u32).clamp(64, 4096);
        self.attack_fade_samples = (((64.0 * (sr / 48_000.0)) + 0.5) as u32).clamp(16, 512);

        self.listener.reset();
        self.listener_dirty = false;
        self.distance_params.reset();
        self.prev_hrtf_mask = 0;
        self.spawn_clock = 0;
        self.shadow_rr_cursor = 0;
        self.underrun_count = 0;
        self.stream_refill_mask = 0;
        self.voice_ended_seq = 0;
        self.last_ended_voice_id = 0;
        self.stolen_voices_count = 0;
        self.overrun_count = 0;
        self.dsp_dropped_packets = 0;
        self.synced_voice_ended_seq = 0;
        self.voice_ended_ring_staging.fill(0);
        self.voice_id_to_slot.fill(UNMAPPED_SLOT);

        let max_fc = self.max_svf_fc_hz;
        for batch in &mut self.batches {
            batch.clear_all(max_fc);
        }

        self.hrtf_bank.init(sr);
        self.assets.reset();
        #[cfg(feature = "procedural-bank")]
        self.assets.init_procedural_bank(slab, sr);
        self.mixer.init(sr);
        self.reverb.init(sr);
        self.limiter.init(sr);
    }

    #[inline]
    fn record_voice_ended(&mut self, voice_id: u16, telemetry: Option<&AudioTelemetryLine>) {
        let slot = (self.voice_ended_seq & AUDIO_VOICE_ENDED_RING_MASK) as usize;
        self.voice_ended_ring_staging[slot] = voice_id;
        self.voice_ended_seq = self.voice_ended_seq.wrapping_add(1);
        self.last_ended_voice_id = voice_id as u32;
        if let Some(t) = telemetry {
            t.store_voice_ended(voice_id);
            self.synced_voice_ended_seq = self.voice_ended_seq;
        }
    }

    /// Applies one `AUDIO_OP_SET_PARAM` (`opcode = 8`) runtime parameter update.
    pub fn handle_set_param(&mut self, param: AudioParamPayload) {
        if !self.initialized {
            return;
        }
        let smooth_ms = if param.smooth_ms.is_finite() {
            param.smooth_ms
        } else {
            0.0
        };
        match param.param_id {
            AUDIO_PARAM_REVERB_RT60_DC => self.reverb.set_rt60_dc(param.value_f32, smooth_ms),
            AUDIO_PARAM_REVERB_RT60_HF => self.reverb.set_rt60_hf(param.value_f32, smooth_ms),
            AUDIO_PARAM_REVERB_DAMPING => self.reverb.set_damping(param.value_f32, smooth_ms),
            AUDIO_PARAM_REVERB_RETURN_GAIN => {
                self.reverb.set_return_gain(param.value_f32, smooth_ms);
            }
            AUDIO_PARAM_REVERB_PRE_DELAY_MS => {
                self.reverb.set_pre_delay_ms(param.value_f32, smooth_ms);
            }
            AUDIO_PARAM_DUCK_DEPTH_DB => self.mixer.set_duck_depth_db(param.value_f32),
            AUDIO_PARAM_DUCK_ATTACK_MS => self.mixer.set_duck_attack_ms(param.value_f32),
            AUDIO_PARAM_DUCK_RELEASE_MS => self.mixer.set_duck_release_ms(param.value_f32),
            AUDIO_PARAM_DUCK_CARVE_DB => self.mixer.set_duck_carve_db(param.value_f32),
            AUDIO_PARAM_DIST_REF_M => {
                if param.value_f32.is_finite() {
                    self.distance_params.ref_m = clamp_f32(param.value_f32, 0.05, 1_000.0);
                    self.listener_dirty = true;
                }
            }
            AUDIO_PARAM_DIST_MAX_M => {
                if param.value_f32.is_finite() {
                    self.distance_params.max_m = clamp_f32(param.value_f32, 0.1, 10_000.0);
                    self.listener_dirty = true;
                }
            }
            AUDIO_PARAM_DIST_ROLLOFF => {
                if param.value_f32.is_finite() {
                    self.distance_params.rolloff = clamp_f32(param.value_f32, 0.0, 8.0);
                    self.listener_dirty = true;
                }
            }
            AUDIO_PARAM_DIST_MODEL => {
                let m = if (param.flags & 1) != 0
                    && param.value_f32.is_finite()
                    && param.value_f32 >= 0.0
                {
                    (param.value_f32 as u32).min(3)
                } else {
                    param.value_u32.min(3)
                };
                self.distance_params.model = m;
                self.listener_dirty = true;
            }
            AUDIO_PARAM_BUS_LPF_HZ_BASE..=AUDIO_PARAM_BUS_LPF_AMBIENCE => {
                let bus_idx = (param.param_id - AUDIO_PARAM_BUS_LPF_HZ_BASE) as usize;
                self.mixer
                    .set_bus_lpf_hz(bus_idx, param.value_f32, smooth_ms);
            }
            _ => {}
        }
    }

    #[inline]
    pub fn commit_asset_direct(&mut self, asset_id: u32, meta: AudioAssetCommitPayload) -> bool {
        let ok = self.assets.commit_asset(asset_id, meta);
        if ok {
            let stream_slot = ((meta.encoding_and_channels >> 8) & 0xFF) as u8;
            if stream_slot < MAX_STREAM_SLOTS {
                // Refill acknowledged: clear the latched refill request bit for this streaming slot.
                self.stream_refill_mask &= !(1u32 << stream_slot);
            }
        }
        ok
    }

    #[inline]
    pub fn record_underrun(&mut self, delta: u32) {
        self.underrun_count = self.underrun_count.saturating_add(delta);
    }

    #[inline]
    pub fn record_overrun(&mut self, delta: u32) {
        self.overrun_count = self.overrun_count.saturating_add(delta);
    }

    #[inline]
    pub fn record_dsp_dropped(&mut self, delta: u32) {
        self.dsp_dropped_packets = self.dsp_dropped_packets.saturating_add(delta);
    }

    /// Updates a voice's continuous 3-biquad HRIR target and marks its filter dirty iff any
    /// stage parameter diverged beyond deadband (`1e-4`), slewing smoothly on the next sub-quantum.
    #[inline(always)]
    fn update_voice_hrtf_target(
        batch: &mut VoiceBatch4,
        li: usize,
        new_target: [HrtfEarTarget; 2],
    ) {
        batch.hrtf_target[li] = new_target;
        batch.hrtf_state[li].mark_dirty_if_changed(&new_target);
    }

    /// Dispatches one 32-byte `AudioCommandPacket` (validated per *Rustonomicon* §2.3 — no enum UB).
    pub fn dispatch_command(&mut self, pkt: &AudioCommandPacket) {
        self.dispatch_command_with_telemetry(pkt, None);
    }

    fn dispatch_command_with_telemetry(
        &mut self,
        pkt: &AudioCommandPacket,
        telemetry: Option<&AudioTelemetryLine>,
    ) {
        match pkt.opcode {
            AUDIO_OP_NOP => {}
            AUDIO_OP_SET_LISTENER_POS => {
                // SAFETY: `pkt.opcode == AUDIO_OP_SET_LISTENER_POS` identifies the `voice` payload arm (`Pod`).
                let v = unsafe { pkt.payload.voice };
                self.listener.set_pos(v.pos_xyz);
                self.listener_dirty = true;
            }
            AUDIO_OP_SET_LISTENER_ROT => {
                // SAFETY: `pkt.opcode == AUDIO_OP_SET_LISTENER_ROT` identifies the `rot` payload arm (`Pod`).
                let r = unsafe { pkt.payload.rot };
                self.listener.set_rot_quat(r.quat_xyzw);
                self.listener_dirty = true;
            }
            AUDIO_OP_PLAY_VOICE => {
                self.handle_play_voice(pkt, telemetry);
            }
            AUDIO_OP_UPDATE_VOICE_SPATIAL => {
                self.handle_update_voice_spatial(pkt);
            }
            AUDIO_OP_STOP_VOICE => {
                self.handle_stop_voice(pkt);
            }
            AUDIO_OP_SET_BUS_GAIN => {
                // SAFETY: `pkt.opcode == AUDIO_OP_SET_BUS_GAIN` identifies the `voice` payload arm (`Pod`).
                let v = unsafe { pkt.payload.voice };
                let bus_id = unpack_bus_id(pkt.bus_and_flags);
                let gain = unpack_gain_q2_14(v.gain_q2_14);
                self.mixer.set_bus_gain(bus_id, gain);
            }
            AUDIO_OP_COMMIT_ASSET => {
                // SAFETY: `pkt.opcode == AUDIO_OP_COMMIT_ASSET` identifies the `asset_commit` payload arm (`Pod`).
                let meta = unsafe { pkt.payload.asset_commit };
                self.commit_asset_direct(pkt.asset_or_tick, meta);
            }
            AUDIO_OP_SET_PARAM => {
                // SAFETY: `pkt.opcode == AUDIO_OP_SET_PARAM` identifies the `param` payload arm (`Pod`).
                let param = unsafe { pkt.payload.param };
                self.handle_set_param(param);
            }
            AUDIO_OP_SET_VOICE_EXT => {
                // SAFETY: `pkt.opcode == AUDIO_OP_SET_VOICE_EXT` identifies the `voice_ext` payload arm (`Pod`).
                let ext = unsafe { pkt.payload.voice_ext };
                self.handle_set_voice_ext(pkt.voice_id, ext);
            }
            _ => {
                // Unknown raw u8 opcode safely ignored (zero UB), counted as dropped packet.
                self.dsp_dropped_packets = self.dsp_dropped_packets.saturating_add(1);
            }
        }
    }

    fn apply_reverb_preset(&mut self, preset: u8) {
        let smooth_ms = if self.reverb.is_active() { 35.0 } else { 0.0 };
        match preset {
            AUDIO_REVERB_PRESET_SMALL_ROOM => {
                self.reverb.set_rt60_dc(0.55, smooth_ms);
                self.reverb.set_rt60_hf(0.28, smooth_ms);
                self.reverb.set_pre_delay_ms(6.0, smooth_ms);
                self.reverb.set_return_gain(0.65, smooth_ms);
            }
            AUDIO_REVERB_PRESET_MEDIUM_HALL => {
                self.reverb.set_rt60_dc(1.45, smooth_ms);
                self.reverb.set_rt60_hf(0.48, smooth_ms);
                self.reverb.set_pre_delay_ms(18.0, smooth_ms);
                self.reverb.set_return_gain(0.85, smooth_ms);
            }
            AUDIO_REVERB_PRESET_LARGE_CATHEDRAL => {
                self.reverb.set_rt60_dc(3.60, smooth_ms);
                self.reverb.set_rt60_hf(1.15, smooth_ms);
                self.reverb.set_pre_delay_ms(32.0, smooth_ms);
                self.reverb.set_return_gain(1.0, smooth_ms);
            }
            AUDIO_REVERB_PRESET_OUTDOOR_SLAP => {
                self.reverb.set_rt60_dc(0.42, smooth_ms);
                self.reverb.set_rt60_hf(0.18, smooth_ms);
                self.reverb.set_pre_delay_ms(48.0, smooth_ms);
                self.reverb.set_return_gain(0.50, smooth_ms);
            }
            _ => {
                self.reverb.set_rt60_dc(1.45, smooth_ms);
                self.reverb.set_rt60_hf(0.48, smooth_ms);
                self.reverb.set_pre_delay_ms(0.0, smooth_ms);
                self.reverb.set_return_gain(1.0, smooth_ms);
            }
        }
    }

    #[inline]
    fn recompute_voice_spatial_slot(&mut self, bi: usize, li: usize) {
        let batch = &mut self.batches[bi];
        if !batch.active[li] {
            return;
        }
        let pos = [batch.pos_x[li], batch.pos_y[li], batch.pos_z[li]];
        let cone_gain = if batch.cone_enabled[li] && batch.spatial_3d[li] {
            compute_cone_gain(
                self.listener.pos,
                pos,
                batch.cone_dir[li],
                batch.cone_inner_cos[li],
                batch.cone_outer_cos[li],
                batch.cone_outer_gain[li],
            )
        } else {
            1.0
        };
        let eff_gain = batch.base_gain[li] * cone_gain;
        if batch.spatial_3d[li] {
            let t = compute_3d_spatial_targets_with_distance(
                &self.listener,
                pos,
                eff_gain,
                batch.obstruction[li],
                batch.occlusion[li],
                batch.reverb_send[li],
                self.sample_rate_hz,
                None,
                self.distance_params,
            );
            batch.gain_l_target[li] = t.gain_l;
            batch.gain_r_target[li] = t.gain_r;
            batch.rev_target[li] = t.reverb_gain;
            batch.delay_l_target[li] = t.delay_l_samples;
            batch.delay_r_target[li] = t.delay_r_samples;
            batch.shadow_mix_l_target[li] = t.shadow_mix_l;
            batch.shadow_mix_r_target[li] = t.shadow_mix_r;
            batch.svf.set_target_log2_fc(li, t.log2_fc_target);
            Self::update_voice_hrtf_target(batch, li, t.hrtf_targets);
        } else {
            batch.gain_l_target[li] = eff_gain;
            batch.gain_r_target[li] = eff_gain;
            batch.rev_target[li] = eff_gain * batch.reverb_send[li];
        }

        if batch.has_doppler[li] {
            let asset_id = batch.asset_id[li] as usize;
            let asset_sr = self.assets.entries[asset_id].sample_rate_hz as f32;
            let doppler =
                compute_doppler_pitch(self.listener.pos, self.listener.vel, pos, batch.vel_xyz[li]);
            let eff_pitch = clamp_f32(batch.base_pitch[li] * doppler, 0.125, 4.0);
            batch.step_ratio[li] =
                clamp_f32(eff_pitch * (asset_sr * self.inv_sample_rate), 0.01, 16.0);
        }
    }

    fn handle_set_voice_ext(&mut self, voice_id: u16, ext: AudioVoiceExtPayload) {
        if (ext.ext_flags & AUDIO_VOICE_EXT_FLAG_LISTENER_VEL) != 0 {
            let vel = [
                (ext.vel_cm_s[0] as f32) * 0.01,
                (ext.vel_cm_s[1] as f32) * 0.01,
                (ext.vel_cm_s[2] as f32) * 0.01,
            ];
            self.listener.set_vel(vel);
            self.listener_dirty = true;
        }
        if (ext.ext_flags & AUDIO_VOICE_EXT_FLAG_REVERB_PRESET) != 0 {
            self.apply_reverb_preset(ext.reverb_preset);
        }

        let encoded = self.voice_id_to_slot[voice_id as usize];
        if encoded == UNMAPPED_SLOT {
            return;
        }
        let s = (encoded - 1) as usize;
        let bi = s >> 2;
        let li = s & 3;
        if !self.batches[bi].active[li] {
            return;
        }

        if (ext.ext_flags & AUDIO_VOICE_EXT_FLAG_START_OFFSET) != 0 {
            let asset_id = self.batches[bi].asset_id[li] as usize;
            let sample_frames = self.assets.entries[asset_id].sample_frames;
            if sample_frames > 0 {
                self.batches[bi].frame_int[li] =
                    ext.start_offset_frames.min(sample_frames.saturating_sub(1));
                self.batches[bi].frame_frac[li] = 0.0;
                self.batches[bi].adpcm_cache[li].invalidate();
            }
        }
        if (ext.ext_flags & AUDIO_VOICE_EXT_FLAG_DOPPLER) != 0 {
            self.batches[bi].has_doppler[li] = true;
            self.batches[bi].vel_xyz[li] = [
                (ext.vel_cm_s[0] as f32) * 0.01,
                (ext.vel_cm_s[1] as f32) * 0.01,
                (ext.vel_cm_s[2] as f32) * 0.01,
            ];
        }
        if (ext.ext_flags & AUDIO_VOICE_EXT_FLAG_CONE) != 0 {
            let dx = (ext.cone_dir_snorm16[0] as f32) * (1.0 / 32_767.0);
            let dy = (ext.cone_dir_snorm16[1] as f32) * (1.0 / 32_767.0);
            let dz = (ext.cone_dir_snorm16[2] as f32) * (1.0 / 32_767.0);
            let n_sq = dx * dx + dy * dy + dz * dz;
            let dir = if n_sq > 1.0e-8 {
                let inv = 1.0 / fast_sqrt(n_sq);
                [dx * inv, dy * inv, dz * inv]
            } else {
                [0.0, 0.0, -1.0]
            };
            self.batches[bi].cone_enabled[li] = true;
            self.batches[bi].cone_dir[li] = dir;
            self.batches[bi].cone_inner_cos[li] = clamp_f32(
                (ext.cone_inner_cos_snorm16 as f32) * (1.0 / 32_767.0),
                -1.0,
                1.0,
            );
            self.batches[bi].cone_outer_cos[li] = clamp_f32(
                (ext.cone_outer_cos_snorm16 as f32) * (1.0 / 32_767.0),
                -1.0,
                1.0,
            );
            self.batches[bi].cone_outer_gain[li] = clamp_f32(
                (ext.cone_outer_gain_unorm8 as f32) * (1.0 / 255.0),
                0.0,
                1.0,
            );
        }

        if (ext.ext_flags & (AUDIO_VOICE_EXT_FLAG_DOPPLER | AUDIO_VOICE_EXT_FLAG_CONE)) != 0 {
            self.recompute_voice_spatial_slot(bi, li);
        }
    }

    fn handle_play_voice(
        &mut self,
        pkt: &AudioCommandPacket,
        telemetry: Option<&AudioTelemetryLine>,
    ) {
        let asset_idx = pkt.asset_or_tick as usize;
        if asset_idx >= MAX_AUDIO_ASSETS || !self.assets.entries[asset_idx].ready {
            self.dsp_dropped_packets = self.dsp_dropped_packets.saturating_add(1);
            return;
        }
        let entry = self.assets.entries[asset_idx];
        // SAFETY: `pkt.opcode == AUDIO_OP_PLAY_VOICE` identifies the `voice` payload arm (`Pod`).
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
            match self.allocate_or_steal_slot(priority_tier, telemetry) {
                Some(s) => s,
                None => return, // All 64 voices have strictly higher priority than incoming sound
            }
        };

        let bi = target_slot >> 2;
        let li = target_slot & 3;
        self.voice_id_to_slot[pkt.voice_id as usize] = (target_slot + 1) as u8;
        self.spawn_clock = self.spawn_clock.wrapping_add(1);

        let base_gain = unpack_gain_q2_14(v.gain_q2_14);
        let raw_pitch = if v.pitch_q4_12 == 0 {
            1.0
        } else {
            clamp_f32(unpack_pitch_q4_12(v.pitch_q4_12), 0.125, 4.0)
        };
        let step_ratio = clamp_f32(
            raw_pitch * ((entry.sample_rate_hz as f32) * self.inv_sample_rate),
            0.01,
            16.0,
        );
        let obs = (v.obstruction_unorm16 as f32) * (1.0 / 65535.0);
        let occ = (v.occlusion_unorm16 as f32) * (1.0 / 65535.0);
        let rev = (v.reverb_send_unorm16 as f32) * (1.0 / 65535.0);

        let clean_pos = [
            if v.pos_xyz[0].is_finite() {
                v.pos_xyz[0]
            } else {
                0.0
            },
            if v.pos_xyz[1].is_finite() {
                v.pos_xyz[1]
            } else {
                0.0
            },
            if v.pos_xyz[2].is_finite() {
                v.pos_xyz[2]
            } else {
                0.0
            },
        ];

        let (gl, gr, grev, dl, dr, sml, smr, log2_fc, hrtf_target) = if spatial_3d {
            let t = compute_3d_spatial_targets_with_distance(
                &self.listener,
                clean_pos,
                base_gain,
                obs,
                occ,
                rev,
                self.sample_rate_hz,
                None,
                self.distance_params,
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
                t.hrtf_targets,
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
                *self.hrtf_bank.get_bin(24), // Level, Front neutral reference
            )
        };

        // Starting a fresh streaming chunk with >= 1.0s audio clears any prior latched refill bit.
        if entry.stream_slot < MAX_STREAM_SLOTS && entry.sample_frames >= entry.sample_rate_hz {
            self.stream_refill_mask &= !(1u32 << entry.stream_slot);
        }

        let max_fc = self.max_svf_fc_hz;
        let inv_sr = self.inv_sample_rate;
        let batch = &mut self.batches[bi];
        batch.active[li] = true;
        batch.looping[li] = looping;
        batch.has_looped[li] = false;
        batch.spatial_3d[li] = spatial_3d;
        batch.bus_id[li] = bus_id;
        batch.priority_tier[li] = priority_tier;
        batch.shadow_use_hrtf[li] = false;
        batch.voice_handle[li] = pkt.voice_id;
        batch.asset_id[li] = asset_idx as u16;
        batch.eof_tail_remaining[li] = 0;
        batch.eof_extra_drain_budget[li] = self.eof_max_extra_drain_samples;
        batch.spawn_order[li] = self.spawn_clock;
        batch.frame_int[li] = 0;
        batch.frame_frac[li] = 0.0;
        batch.step_ratio[li] = step_ratio;
        batch.base_pitch[li] = raw_pitch;

        batch.pos_x[li] = clean_pos[0];
        batch.pos_y[li] = clean_pos[1];
        batch.pos_z[li] = clean_pos[2];
        batch.vel_xyz[li] = [0.0; 3];
        batch.has_doppler[li] = false;
        batch.cone_enabled[li] = false;
        batch.cone_dir[li] = [0.0, 0.0, -1.0];
        batch.cone_inner_cos[li] = 1.0;
        batch.cone_outer_cos[li] = -1.0;
        batch.cone_outer_gain[li] = 1.0;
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
        batch.hrtf_target[li] = hrtf_target;
        batch.hrtf_state[li].snap_to(&hrtf_target);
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
        if !self.batches[bi].active[li] {
            return;
        }

        // SAFETY: `pkt.opcode == AUDIO_OP_UPDATE_VOICE_SPATIAL` identifies the `voice` payload arm (`Pod`).
        let v = unsafe { pkt.payload.voice };
        let base_gain = unpack_gain_q2_14(v.gain_q2_14);
        let obs = (v.obstruction_unorm16 as f32) * (1.0 / 65535.0);
        let occ = (v.occlusion_unorm16 as f32) * (1.0 / 65535.0);
        let rev = (v.reverb_send_unorm16 as f32) * (1.0 / 65535.0);

        if v.pitch_q4_12 > 0 {
            let asset_id = self.batches[bi].asset_id[li] as usize;
            let asset_sr = self.assets.entries[asset_id].sample_rate_hz as f32;
            let raw_pitch = clamp_f32(unpack_pitch_q4_12(v.pitch_q4_12), 0.125, 4.0);
            self.batches[bi].base_pitch[li] = raw_pitch;
            let doppler = if self.batches[bi].has_doppler[li] {
                compute_doppler_pitch(
                    self.listener.pos,
                    self.listener.vel,
                    [
                        self.batches[bi].pos_x[li],
                        self.batches[bi].pos_y[li],
                        self.batches[bi].pos_z[li],
                    ],
                    self.batches[bi].vel_xyz[li],
                )
            } else {
                1.0
            };
            let eff_pitch = clamp_f32(raw_pitch * doppler, 0.125, 4.0);
            self.batches[bi].step_ratio[li] =
                clamp_f32(eff_pitch * (asset_sr * self.inv_sample_rate), 0.01, 16.0);
        }

        if v.pos_xyz[0].is_finite() && v.pos_xyz[1].is_finite() && v.pos_xyz[2].is_finite() {
            self.batches[bi].pos_x[li] = v.pos_xyz[0];
            self.batches[bi].pos_y[li] = v.pos_xyz[1];
            self.batches[bi].pos_z[li] = v.pos_xyz[2];
        }
        self.batches[bi].base_gain[li] = base_gain;
        self.batches[bi].obstruction[li] = obs;
        self.batches[bi].occlusion[li] = occ;
        self.batches[bi].reverb_send[li] = rev;

        self.recompute_voice_spatial_slot(bi, li);
    }

    fn handle_stop_voice(&mut self, pkt: &AudioCommandPacket) {
        let encoded = self.voice_id_to_slot[pkt.voice_id as usize];
        if encoded == UNMAPPED_SLOT {
            return;
        }
        let s = (encoded - 1) as usize;
        let bi = s >> 2;
        let li = s & 3;
        // SAFETY: `pkt.opcode == AUDIO_OP_STOP_VOICE` identifies the `voice` payload arm (`Pod`).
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
    fn allocate_or_steal_slot(
        &mut self,
        new_priority: u8,
        telemetry: Option<&AudioTelemetryLine>,
    ) -> Option<usize> {
        for s in 0..MAX_PRIMARY_VOICES {
            if !self.batches[s >> 2].active[s & 3] {
                return Some(s);
            }
        }

        // All 64 primary slots active -> score candidates for click-free voice stealing.
        // Strictly prioritize already-stopping voices (even above priority tier!), then lowest
        // priority <= new_priority, then quietest quantized loudness bin (strict weak ordering!),
        // then oldest (wrapping u32 age compare).
        let mut best_slot: Option<usize> = None;
        let mut best_stopping = false;
        let mut best_pri = u8::MAX;
        let mut best_loud_bin = u32::MAX;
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
            let loud_bin = (clamp_f32(loud, 0.0, 100.0) * 50.0) as u32;
            let age = b.spawn_order[li];

            let better = if best_slot.is_none() {
                true
            } else if is_stopping != best_stopping {
                is_stopping
            } else if pri != best_pri {
                pri < best_pri
            } else if loud_bin != best_loud_bin {
                loud_bin < best_loud_bin
            } else {
                (age.wrapping_sub(best_age) as i32) < 0
            };

            if better {
                best_slot = Some(cand);
                best_stopping = is_stopping;
                best_pri = pri;
                best_loud_bin = loud_bin;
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
            self.stolen_voices_count = self.stolen_voices_count.saturating_add(1);
            self.migrate_primary_to_shadow_fade(victim);
            self.record_voice_ended(old_handle, telemetry);
            Some(victim)
        } else {
            None
        }
    }

    /// Copies a live primary voice's cursor, SVF capacitor states (`ic1eq/ic2eq`), ITD ring,
    /// Thiran all-pass states, 2-slot ADPCM block cache, and active HRTF state into one of the
    /// 8 shadow steal-fade slots (`64..71`) for a guaranteed `8.0 ms` click-free fade to `0.0`.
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
        let fade_len = self.default_steal_fade_samples.max(64);

        // Split primary vs shadow batches cleanly via `split_at_mut` so we copy `itd_ring` directly
        // without allocating a 2 KiB stack copy!
        let (prim_slice, shad_slice) = self.batches.split_at_mut(PRIMARY_BATCHES);
        let pb = &mut prim_slice[p_bi];
        let sb = &mut shad_slice[s_bi - PRIMARY_BATCHES];

        let cur_env = pb.env_curr[p_li];
        sb.active[s_li] = true;
        sb.looping[s_li] = pb.looping[p_li];
        sb.has_looped[s_li] = pb.has_looped[p_li];
        sb.spatial_3d[s_li] = pb.spatial_3d[p_li];
        sb.bus_id[s_li] = pb.bus_id[p_li];
        sb.priority_tier[s_li] = 0;
        sb.shadow_use_hrtf[s_li] = pb.hrtf_wet[p_li] > 0.01;
        sb.hrtf_wet[s_li] = pb.hrtf_wet[p_li];
        sb.asset_id[s_li] = pb.asset_id[p_li];
        sb.eof_tail_remaining[s_li] = pb.eof_tail_remaining[p_li];
        sb.eof_extra_drain_budget[s_li] = pb.eof_extra_drain_budget[p_li];
        sb.frame_int[s_li] = pb.frame_int[p_li];
        sb.frame_frac[s_li] = pb.frame_frac[p_li];
        sb.step_ratio[s_li] = pb.step_ratio[p_li];
        sb.obstruction[s_li] = pb.obstruction[p_li];
        sb.occlusion[s_li] = pb.occlusion[p_li];
        sb.gain_l_curr[s_li] = pb.gain_l_curr[p_li];
        sb.gain_l_target[s_li] = pb.gain_l_curr[p_li];
        sb.gain_r_curr[s_li] = pb.gain_r_curr[p_li];
        sb.gain_r_target[s_li] = pb.gain_r_curr[p_li];
        sb.rev_curr[s_li] = pb.rev_curr[p_li];
        sb.rev_target[s_li] = pb.rev_curr[p_li];
        sb.env_curr[s_li] = cur_env;
        sb.env_step[s_li] = -cur_env / (fade_len as f32);
        sb.stopping[s_li] = true;
        sb.delay_l_curr[s_li] = pb.delay_l_curr[p_li];
        sb.delay_l_target[s_li] = pb.delay_l_curr[p_li];
        sb.delay_r_curr[s_li] = pb.delay_r_curr[p_li];
        sb.delay_r_target[s_li] = pb.delay_r_curr[p_li];
        sb.shadow_mix_l_curr[s_li] = pb.shadow_mix_l_curr[p_li];
        sb.shadow_mix_l_target[s_li] = pb.shadow_mix_l_curr[p_li];
        sb.shadow_mix_r_curr[s_li] = pb.shadow_mix_r_curr[p_li];
        sb.shadow_mix_r_target[s_li] = pb.shadow_mix_r_curr[p_li];
        sb.shadow_lp_l[s_li] = pb.shadow_lp_l[p_li];
        sb.shadow_lp_r[s_li] = pb.shadow_lp_r[p_li];
        sb.itd_write_idx[s_li] = pb.itd_write_idx[p_li];
        sb.itd_ring[s_li].copy_from_slice(&pb.itd_ring[p_li]);
        sb.hrtf_target[s_li] = pb.hrtf_target[p_li];
        sb.hrtf_state[s_li] = pb.hrtf_state[p_li];
        sb.hrtf_state[s_li].dirty = false;
        sb.adpcm_cache[s_li] = pb.adpcm_cache[p_li];
        sb.svf.ic1eq[s_li] = pb.svf.ic1eq[p_li];
        sb.svf.ic2eq[s_li] = pb.svf.ic2eq[p_li];
        sb.svf.a1[s_li] = pb.svf.a1[p_li];
        sb.svf.a2[s_li] = pb.svf.a2[p_li];
        sb.svf.a3[s_li] = pb.svf.a3[p_li];
        sb.svf.log2_fc_curr[s_li] = pb.svf.log2_fc_curr[p_li];
        sb.svf.log2_fc_target[s_li] = pb.svf.log2_fc_curr[p_li];
        sb.svf.coeffs_dirty[s_li] = 0;

        pb.active[p_li] = false;
    }

    fn refresh_all_spatial_targets_for_listener(&mut self) {
        for bi in 0..PRIMARY_BATCHES {
            for li in 0..4 {
                if self.batches[bi].active[li]
                    && (self.batches[bi].spatial_3d[li] || self.batches[bi].has_doppler[li])
                {
                    self.recompute_voice_spatial_slot(bi, li);
                }
            }
        }
        self.listener_dirty = false;
    }

    /// Selects up to 8 highest-ranked active, non-stopping 3D voices (`64-bit` mask over slots `0..63`)
    /// by `(priority_tier, estimated_audibility)` with `+15%` retention hysteresis to receive
    /// continuous $C^1$ direct 3-biquad Minimum-Phase Cytomic HRIR filtering.
    fn select_top8_hrtf_mask(&mut self) -> u64 {
        let mut top_slots = [0usize; 8];
        let mut top_scores = [-1.0f32; 8];
        let mut count = 0usize;
        let prev_mask = self.prev_hrtf_mask;

        for s in 0..MAX_PRIMARY_VOICES {
            let b = &self.batches[s >> 2];
            let li = s & 3;
            if !b.active[li] || !b.spatial_3d[li] || b.stopping[li] {
                continue;
            }
            let mut aud =
                (b.gain_l_target[li].abs() + b.gain_r_target[li].abs()) * b.env_curr[li].max(0.10);
            if ((prev_mask >> s) & 1) != 0 {
                aud *= 1.15; // +1.2 dB retention hysteresis suppresses Top-8 thrashing
            }
            let score = (b.priority_tier[li] as f32) * 16.0 + aud.min(15.0);

            if count < 8 {
                let mut pos = count;
                while pos > 0 && score > top_scores[pos - 1] {
                    top_scores[pos] = top_scores[pos - 1];
                    top_slots[pos] = top_slots[pos - 1];
                    pos -= 1;
                }
                top_scores[pos] = score;
                top_slots[pos] = s;
                count += 1;
            } else if score > top_scores[7] {
                let mut pos = 7;
                while pos > 0 && score > top_scores[pos - 1] {
                    top_scores[pos] = top_scores[pos - 1];
                    top_slots[pos] = top_slots[pos - 1];
                    pos -= 1;
                }
                top_scores[pos] = score;
                top_slots[pos] = s;
            }
        }

        let mut mask = 0u64;
        for &slot in &top_slots[..count] {
            mask |= 1u64 << slot;
        }
        self.prev_hrtf_mask = mask;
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

        if self.synced_voice_ended_seq != self.voice_ended_seq {
            let pending = self
                .voice_ended_seq
                .wrapping_sub(self.synced_voice_ended_seq);
            let count = pending.min(AUDIO_VOICE_ENDED_RING_CAPACITY as u32);
            let start_seq = self.voice_ended_seq.wrapping_sub(count);
            for i in 0..count {
                let slot = (start_seq.wrapping_add(i) & AUDIO_VOICE_ENDED_RING_MASK) as usize;
                telemetry.store_voice_ended(self.voice_ended_ring_staging[slot]);
            }
            self.synced_voice_ended_seq = self.voice_ended_seq;
        }

        for pkt in inbox {
            self.dispatch_command_with_telemetry(pkt, Some(telemetry));
        }

        if self.listener_dirty {
            self.refresh_all_spatial_targets_for_listener();
        }

        self.mixer.clear_buffers();
        // NOTE: `self.stream_refill_mask` stays latched across quanta until a streaming slot is
        // re-committed via `commit_asset_direct` / `AUDIO_OP_COMMIT_ASSET` (or re-triggered full),
        // preventing short chunks from being missed between 60 Hz / 250 ms telemetry polls!

        let hrtf_mask = self.select_top8_hrtf_mask();

        for bi in 0..TOTAL_BATCHES {
            let any_active = self.batches[bi].active[0]
                || self.batches[bi].active[1]
                || self.batches[bi].active[2]
                || self.batches[bi].active[3];
            if any_active {
                let (ended_ids, ended_len) = self.render_voice_batch4(slab, bi, hrtf_mask);
                for &vid in &ended_ids[..ended_len] {
                    self.record_voice_ended(vid, Some(telemetry));
                }
            }
        }

        // Pass 1: 5-bus priority mix + sample-accurate interpolated & ducked reverb send ->
        // Pass 2: Diffuse 8-line Householder FDN reverb ->
        // Pass 3: Dedicated Master fader -> 1.5 ms 4x-ISP lookahead brickwall limiter
        self.mixer
            .mix_buses_and_reverb_send(&mut self.dry_mix_l, &mut self.dry_mix_r);
        self.reverb.process_quantum_128(
            &self.mixer.reverb_send,
            &mut self.reverb_wet_l,
            &mut self.reverb_wet_r,
        );
        self.mixer.apply_master_fader(
            &self.dry_mix_l,
            &self.dry_mix_r,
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
        telemetry.store_extended_metrics(
            self.stolen_voices_count,
            self.overrun_count,
            self.limiter.limiter_gr_q16(),
            self.dsp_dropped_packets,
            u32::from(self.reverb.is_active()),
        );
    }

    #[inline]
    pub fn count_active_primary_voices(&self) -> u32 {
        let mut count = 0u32;
        for batch in &self.batches[..PRIMARY_BATCHES] {
            let a = &batch.active;
            count += (a[0] as u32) + (a[1] as u32) + (a[2] as u32) + (a[3] as u32);
        }
        count
    }

    fn render_voice_batch4(
        &mut self,
        slab: &SampleSlab,
        bi: usize,
        hrtf_mask: u64,
    ) -> ([u16; 4], usize) {
        let mut ended_voices = [0u16; 4];
        let mut ended_count = 0usize;
        let batch = &mut self.batches[bi];
        let beta = self.svf_subquantum_beta;
        let inv_sr = self.inv_sample_rate;
        let max_fc = self.max_svf_fc_hz;
        let shadow_alpha = self.head_shadow_alpha;
        let smooth_alpha = self.param_smooth_alpha;
        let hrtf_xfade_step = self.hrtf_xfade_step;
        let hrtf_biquad_beta = self.hrtf_biquad_beta;
        let eof_drain_len = self.eof_tail_drain_samples;

        let mut raw_mono_sub = [F32x4::splat(0.0); 16];
        let mut raw_mono_pre_svf = [[0.0f32; 16]; 4];
        let mut filtered_lanes = [[0.0f32; 16]; 4];
        let mut stereo_2d_l = [[0.0f32; 16]; 4];
        let mut stereo_2d_r = [[0.0f32; 16]; 4];

        for sub in 0..8 {
            let base_n = sub * 16;
            const LANE_NOT_FINISHED: usize = usize::MAX;
            let mut lane_finished_at = [LANE_NOT_FINISHED; 4];
            let mut any_3d_in_batch = false;

            // 1. Gather & Mono-First 4-Point Catmull-Rom Cubic `pitch_q8_8` Resampling
            for li in 0..4 {
                if !batch.active[li] {
                    raw_mono_pre_svf[li].fill(0.0);
                    continue;
                }
                let is_3d = batch.spatial_3d[li];
                if is_3d {
                    any_3d_in_batch = true;
                }

                let entry = &self.assets.entries[batch.asset_id[li] as usize];
                let entry_ready = entry.ready && entry.sample_frames > 0;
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
                let span = end_limit.saturating_sub(start_limit).max(1);
                let step = batch.step_ratio[li];
                let unity_step = (step - 1.0).abs() <= 1.0e-5;
                let is_stereo_2d = !is_3d && entry.channels == 2;
                let f32_ch = entry.channels as usize;
                let f32_ptr: *const f32 = if !is_stereo_2d
                    && step <= 1.05
                    && entry_ready
                    && entry.format == AUDIO_FMT_PCM_F32
                    && (entry.channels == 1 || entry.channels == 2)
                    && (entry.slab_byte_offset & 3) == 0
                    && (entry.slab_byte_offset as usize)
                        .saturating_add((entry.sample_frames as usize) * f32_ch * 4)
                        <= DSP_SLAB_CAPACITY_BYTES
                {
                    // SAFETY: Guard above guarantees 4-byte alignment and `slab_byte_offset + frames * ch * 4 <= DSP_SLAB_CAPACITY_BYTES`.
                    unsafe { slab.0.as_ptr().add(entry.slab_byte_offset as usize) as *const f32 }
                } else {
                    core::ptr::null()
                };
                let read_mono = |idx: u32, cache: &mut ImaAdpcmBlockCache| -> f32 {
                    if !f32_ptr.is_null() {
                        let f = if idx < entry.sample_frames {
                            idx as usize
                        } else {
                            (entry.sample_frames - 1) as usize
                        };
                        // SAFETY: `f < entry.sample_frames`, and `f32_ptr` was validated above to span `sample_frames * f32_ch` floats inside `slab.0`.
                        unsafe {
                            if f32_ch == 2 {
                                let p = f32_ptr.add(f * 2);
                                0.5 * (sanitize_scalar(*p) + sanitize_scalar(*p.add(1)))
                            } else {
                                sanitize_scalar(*f32_ptr.add(f))
                            }
                        }
                    } else {
                        fetch_asset_frame_mono_cached(slab, entry, idx, cache)
                    }
                };
                let mut cached_f0 = u32::MAX;
                let mut cached_has_looped = false;
                let mut w0 = 0.0f32;
                let mut w1 = 0.0f32;
                let mut w2 = 0.0f32;
                let mut w3 = 0.0f32;

                for s in 0..16 {
                    if batch.eof_tail_remaining[li] > 0 {
                        batch.eof_tail_remaining[li] -= 1;
                        raw_mono_pre_svf[li][s] = 0.0;
                        if !is_3d {
                            stereo_2d_l[li][s] = 0.0;
                            stereo_2d_r[li][s] = 0.0;
                        }
                        if batch.eof_tail_remaining[li] == 0 {
                            // Extend occluded 3D tail drain dynamically (up to 10 ms / 1536 samples)
                            // while SVF/shadow/HRIR integrator energy remains audible (>= 1e-4).
                            let mut tail_energy = batch.svf.ic1eq[li].abs()
                                + batch.svf.ic2eq[li].abs()
                                + batch.shadow_lp_l[li].abs()
                                + batch.shadow_lp_r[li].abs();
                            if batch.hrtf_wet[li] > 0.001 {
                                for ear in 0..2 {
                                    for st in 0..3 {
                                        tail_energy += batch.hrtf_state[li].ic1[ear][st].abs()
                                            + batch.hrtf_state[li].ic2[ear][st].abs();
                                    }
                                }
                            }
                            if is_3d
                                && tail_energy >= 1.0e-4
                                && batch.eof_extra_drain_budget[li] > 0
                            {
                                let ext = batch.eof_extra_drain_budget[li].min(16);
                                batch.eof_extra_drain_budget[li] -= ext;
                                batch.eof_tail_remaining[li] = ext;
                            } else {
                                lane_finished_at[li] = s + 1;
                                raw_mono_pre_svf[li][(s + 1)..16].fill(0.0);
                                break;
                            }
                        }
                        continue;
                    }

                    if !entry_ready {
                        lane_finished_at[li] = s;
                        raw_mono_pre_svf[li][s..16].fill(0.0);
                        break;
                    }

                    let f0 = batch.frame_int[li].min(end_limit.saturating_sub(1));
                    let frac = batch.frame_frac[li];
                    let has_looped = batch.has_looped[li];

                    if is_stereo_2d {
                        let (sl, sr_val) = if step > 1.05 {
                            fetch_decimated_stereo(
                                slab,
                                entry,
                                f0,
                                frac,
                                step,
                                start_limit,
                                end_limit,
                                span,
                                is_loop,
                                has_looped,
                                &mut batch.adpcm_cache[li],
                            )
                        } else if frac <= 1.0e-5 && unity_step {
                            fetch_asset_frame_stereo_cached(
                                slab,
                                entry,
                                f0,
                                &mut batch.adpcm_cache[li],
                            )
                        } else {
                            let fm1 = if f0 == start_limit && is_loop && has_looped {
                                end_limit - 1
                            } else {
                                f0.saturating_sub(1)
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
                            let (l0, r0) = fetch_asset_frame_stereo_cached(slab, entry, fm1, cache);
                            let (l1, r1) = fetch_asset_frame_stereo_cached(slab, entry, f0, cache);
                            let (l2, r2) = fetch_asset_frame_stereo_cached(slab, entry, f1, cache);
                            let (l3, r3) = fetch_asset_frame_stereo_cached(slab, entry, f2, cache);
                            (
                                catmull_rom(l0, l1, l2, l3, frac),
                                catmull_rom(r0, r1, r2, r3, frac),
                            )
                        };
                        let clean_l = sanitize_scalar(sl);
                        let clean_r = sanitize_scalar(sr_val);
                        raw_mono_pre_svf[li][s] = 0.5 * (clean_l + clean_r);
                        stereo_2d_l[li][s] = clean_l;
                        stereo_2d_r[li][s] = clean_r;
                    } else {
                        // Fast mono-first path: 3D voices and mono 2D assets execute only 1x resampler!
                        let mono = if step > 1.05 {
                            fetch_decimated_mono(
                                slab,
                                entry,
                                f0,
                                frac,
                                step,
                                start_limit,
                                end_limit,
                                span,
                                is_loop,
                                has_looped,
                                &mut batch.adpcm_cache[li],
                            )
                        } else if frac <= 1.0e-5 && unity_step {
                            read_mono(f0, &mut batch.adpcm_cache[li])
                        } else {
                            if cached_f0 != u32::MAX
                                && f0 == cached_f0 + 1
                                && f0 > start_limit + 1
                                && f0 + 2 < end_limit
                            {
                                w0 = w1;
                                w1 = w2;
                                w2 = w3;
                                w3 = read_mono(f0 + 2, &mut batch.adpcm_cache[li]);
                                cached_f0 = f0;
                                cached_has_looped = has_looped;
                            } else if cached_f0 != f0 || cached_has_looped != has_looped {
                                let fm1 = if f0 == start_limit && is_loop && has_looped {
                                    end_limit - 1
                                } else {
                                    f0.saturating_sub(1)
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
                                w0 = read_mono(fm1, cache);
                                w1 = read_mono(f0, cache);
                                w2 = read_mono(f1, cache);
                                w3 = read_mono(f2, cache);
                                cached_f0 = f0;
                                cached_has_looped = has_looped;
                            }
                            catmull_rom(w0, w1, w2, w3, frac)
                        };
                        let clean_m = sanitize_scalar(mono);
                        raw_mono_pre_svf[li][s] = clean_m;
                        if !is_3d {
                            stereo_2d_l[li][s] = clean_m;
                            stereo_2d_r[li][s] = clean_m;
                        }
                    }

                    // Streaming stem low-watermark telemetry (< 1.0s remaining across all 32 slots `0..=31`)
                    if !batch.stopping[li]
                        && entry.stream_slot < MAX_STREAM_SLOTS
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
                            batch.has_looped[li] = true;
                            next_int = start_limit + ((next_int - start_limit) % span);
                            batch.frame_int[li] = next_int;
                        } else {
                            if !batch.stopping[li] && entry.stream_slot < MAX_STREAM_SLOTS {
                                self.underrun_count = self.underrun_count.saturating_add(1);
                            }
                            if is_3d {
                                batch.eof_tail_remaining[li] = eof_drain_len;
                            } else {
                                lane_finished_at[li] = s + 1;
                                raw_mono_pre_svf[li][(s + 1)..16].fill(0.0);
                                break;
                            }
                        }
                    } else {
                        batch.frame_int[li] = next_int;
                    }
                }
            }

            // 2. Dirty-Gated 4-Wide SIMD Cytomic Trapezoidal SVF Low-Pass (skipped for pure-2D batches!)
            if any_3d_in_batch {
                for s in 0..16 {
                    raw_mono_sub[s] = F32x4::new(
                        raw_mono_pre_svf[0][s],
                        raw_mono_pre_svf[1][s],
                        raw_mono_pre_svf[2][s],
                        raw_mono_pre_svf[3][s],
                    );
                }
                batch.svf.update_subquantum_coeffs(beta, inv_sr, max_fc);
                batch.svf.process_subquantum_16(&mut raw_mono_sub);

                for s in 0..16 {
                    let vals = raw_mono_sub[s].to_array();
                    filtered_lanes[0][s] = vals[0];
                    filtered_lanes[1][s] = vals[1];
                    filtered_lanes[2][s] = vals[2];
                    filtered_lanes[3][s] = vals[3];
                }
            }

            // 3. Spatialize (Series Mirrored-Ring Woodworth ITD with 4-Point Cubic Lagrange FIR ->
            //    Optional Audibility-Ranked Top-8 Continuous 3-Biquad Minimum-Phase Cytomic HRIR ->
            //    Cranial Head-Shadow Shelf) and accumulate into 5 priority buses + reverb send!
            for li in 0..4 {
                if !batch.active[li] {
                    continue;
                }

                let global_slot = (bi << 2) + li;
                // Stopping primary voices that were ALREADY in HRTF keep HRTF through fade-out
                // (consistent with stolen shadow lanes) without stealing a Top-8 active slot!
                let want_hrtf = if global_slot < MAX_PRIMARY_VOICES {
                    ((hrtf_mask >> global_slot) & 1) != 0
                        || (batch.stopping[li] && batch.hrtf_wet[li] > 0.01)
                } else {
                    batch.shadow_use_hrtf[li]
                };
                let bus = (batch.bus_id[li] as usize).min(NUM_MIX_BUSES - 1);
                let is_3d = batch.spatial_3d[li];
                let occ = batch.occlusion[li];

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
                let mut sh_lp_l = batch.shadow_lp_l[li];
                let mut sh_lp_r = batch.shadow_lp_r[li];
                let mut w_idx = batch.itd_write_idx[li];

                // On brand-new spawn (`env == 0.0`), snap `hrtf_wet` to target immediately (zero click!)
                if env == 0.0 && env_step > 0.0 {
                    hrtf_w = if want_hrtf { 1.0 } else { 0.0 };
                }

                // Update continuous 3-biquad Cytomic HRIR coefficients once per 16-sample sub-quantum.
                // When re-entering Top-8 from faded-out (`hrtf_w <= 0.001`), snap cleanly to the
                // target and clear stale `ic1`/`ic2` integrator states before fading `0 -> 1`.
                let hrtf_active = is_3d && (want_hrtf || hrtf_w > 0.001);
                if is_3d && want_hrtf && hrtf_w <= 0.001 {
                    let target = batch.hrtf_target[li];
                    batch.hrtf_state[li].snap_to(&target);
                } else if hrtf_active {
                    let target = batch.hrtf_target[li];
                    batch.hrtf_state[li].update_subquantum(&target, hrtf_biquad_beta);
                }

                let stop_s = lane_finished_at[li];
                let mut deactivated = false;
                let gains_moving = (gl_target - gl).abs() >= 1.0e-7
                    || (gr_target - gr).abs() >= 1.0e-7
                    || (rev_target - grev).abs() >= 1.0e-7
                    || (sm_l_target - sm_l).abs() >= 1.0e-7
                    || (sm_r_target - sm_r).abs() >= 1.0e-7;
                if !gains_moving {
                    gl = gl_target;
                    gr = gr_target;
                    grev = rev_target;
                    sm_l = sm_l_target;
                    sm_r = sm_r_target;
                }
                let delay_moving = is_3d && (dl != dl_target || dr != dr_target);
                let (d_int_l, c0_l, c1_l, c2_l, c3_l) = if is_3d && !delay_moving {
                    cubic_lagrange_coeffs(dl)
                } else {
                    (1, 0.0, 1.0, 0.0, 0.0)
                };
                let (d_int_r, c0_r, c1_r, c2_r, c3_r) = if is_3d && !delay_moving {
                    cubic_lagrange_coeffs(dr)
                } else {
                    (1, 0.0, 1.0, 0.0, 0.0)
                };
                let env_moving = env_step != 0.0;
                let hrtf_steady_on = hrtf_w >= 0.999 && want_hrtf;
                let hrtf_steady_off = !want_hrtf && hrtf_w <= 0.0;

                for s_idx in 0..16 {
                    if s_idx >= stop_s {
                        deactivated = true;
                        break;
                    }
                    let n = base_n + s_idx;

                    // Micro-attack / steal-fade envelope ramp
                    if env_moving {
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
                    if gains_moving {
                        gl += smooth_alpha * (gl_target - gl);
                        gr += smooth_alpha * (gr_target - gr);
                        grev += smooth_alpha * (rev_target - grev);
                        sm_l += smooth_alpha * (sm_l_target - sm_l);
                        sm_r += smooth_alpha * (sm_r_target - sm_r);
                    }

                    if is_3d {
                        let filt_sample = filtered_lanes[li][s_idx];
                        let ring = &mut batch.itd_ring[li];
                        // Double-write into mirrored ring (`[w]` & `[w + 256]`) for branchless cubic reads
                        ring[w_idx] = filt_sample;
                        ring[w_idx + ITD_BUF_LEN] = filt_sample;

                        // Unified phase-aligned 4-point cubic Lagrange FIR Woodworth ITD
                        // (zero IIR feedback state -> zero integer-hop clicks & zero subnormal decay!)
                        let (itd_l, itd_r) = if delay_moving {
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
                            (
                                read_cubic_lagrange_itd(ring, w_idx, dl),
                                read_cubic_lagrange_itd(ring, w_idx, dr),
                            )
                        } else {
                            (
                                eval_cubic_lagrange_itd(
                                    ring, w_idx, d_int_l, c0_l, c1_l, c2_l, c3_l,
                                ),
                                eval_cubic_lagrange_itd(
                                    ring, w_idx, d_int_r, c0_r, c1_r, c2_r, c3_r,
                                ),
                            )
                        };

                        // Smooth sample-rate-scaled ~3 ms Top-8 HRTF entry/exit crossfade
                        if !hrtf_steady_on && !hrtf_steady_off {
                            if want_hrtf && hrtf_w < 1.0 {
                                hrtf_w = (hrtf_w + hrtf_xfade_step).min(1.0);
                            } else if !want_hrtf && hrtf_w > 0.0 {
                                hrtf_w = (hrtf_w - hrtf_xfade_step).max(0.0);
                            }
                        }

                        // Series pipeline: Cubic Lagrange Woodworth ITD -> Optional Top-8 continuous
                        // 3-Biquad Minimum-Phase Cytomic HRIR -> Cranial ILD shelf
                        let (post_hrtf_l, post_hrtf_r) = if hrtf_steady_off {
                            (itd_l, itd_r)
                        } else if hrtf_steady_on {
                            batch.hrtf_state[li].process_stereo_sample(itd_l, itd_r)
                        } else if hrtf_w > 0.001 {
                            let (hl, hr) = batch.hrtf_state[li].process_stereo_sample(itd_l, itd_r);
                            if hrtf_w >= 0.999 {
                                (hl, hr)
                            } else {
                                (itd_l + hrtf_w * (hl - itd_l), itd_r + hrtf_w * (hr - itd_r))
                            }
                        } else {
                            (itd_l, itd_r)
                        };

                        // Cranial 1-pole head-shadow ILD shelf (> 1.5 kHz attenuation on contralateral ear)
                        sh_lp_l += shadow_alpha * (post_hrtf_l - sh_lp_l);
                        sh_lp_r += shadow_alpha * (post_hrtf_r - sh_lp_r);
                        let ear_l = post_hrtf_l * (1.0 - sm_l) + sh_lp_l * sm_l;
                        let ear_r = post_hrtf_r * (1.0 - sm_r) + sh_lp_r * sm_r;

                        w_idx = (w_idx + 1) & ITD_BUF_MASK;

                        self.mixer.bus_l[bus][n] += ear_l * (gl * env);
                        self.mixer.bus_r[bus][n] += ear_r * (gr * env);

                        // Physical Obstruction vs Occlusion per-bus reverb send (scaled & ducked sample-accurately
                        // inside `PriorityBusMixer5::mix_buses_and_reverb_send`!):
                        // - Obstruction (`occ == 0`): taps PRE-SVF full-bandwidth mono
                        // - Occlusion (`occ == 1`): taps POST-SVF muffled mono (`<= 351 Hz`) + `-9 dB` send attenuation
                        let raw_sample = raw_mono_pre_svf[li][s_idx];
                        let rev_src = raw_sample + occ * (filt_sample - raw_sample);
                        self.mixer.bus_rev[bus][n] += rev_src * (grev * env);
                    } else {
                        // Non-panned 2D / Hamasaki decorrelated stereo bed (already sanitized)
                        let sl = stereo_2d_l[li][s_idx];
                        let sr_v = stereo_2d_r[li][s_idx];
                        self.mixer.bus_l[bus][n] += sl * (gl * env);
                        self.mixer.bus_r[bus][n] += sr_v * (gr * env);
                        self.mixer.bus_rev[bus][n] += 0.5 * (sl + sr_v) * (grev * env);
                    }
                }

                // Handle exact `s == 15` EOF (`stop_s == 16`), which completes the final sample
                // of the 16-sample sub-quantum and must deactivate before the next sub-quantum.
                if stop_s <= 16 {
                    deactivated = true;
                }

                // 16-sample sub-quantum zero-subnormal snap/flush on ALL persistent smoother & filter states!
                if hrtf_active {
                    batch.hrtf_state[li].sanitize_states();
                }
                batch.shadow_lp_l[li] = sanitize_scalar(sh_lp_l);
                batch.shadow_lp_r[li] = sanitize_scalar(sh_lp_r);
                batch.gain_l_curr[li] = snap_and_sanitize(gl, gl_target);
                batch.gain_r_curr[li] = snap_and_sanitize(gr, gr_target);
                batch.rev_curr[li] = snap_and_sanitize(grev, rev_target);
                batch.delay_l_curr[li] = dl;
                batch.delay_r_curr[li] = dr;
                batch.shadow_mix_l_curr[li] = snap_and_sanitize(sm_l, sm_l_target);
                batch.shadow_mix_r_curr[li] = snap_and_sanitize(sm_r, sm_r_target);
                batch.env_curr[li] = env;
                batch.hrtf_wet[li] = hrtf_w;
                batch.itd_write_idx[li] = w_idx;

                if deactivated {
                    batch.active[li] = false;
                    batch.stopping[li] = false;
                    batch.has_looped[li] = false;
                    batch.shadow_use_hrtf[li] = false;
                    batch.eof_tail_remaining[li] = 0;
                    batch.eof_extra_drain_budget[li] = 0;
                    batch.env_curr[li] = 0.0;
                    batch.env_step[li] = 0.0;
                    batch.hrtf_wet[li] = 0.0;
                    batch.hrtf_state[li].reset_zero();
                    if bi < PRIMARY_BATCHES {
                        let h = batch.voice_handle[li] as usize;
                        if self.voice_id_to_slot[h] == ((bi << 2) + li + 1) as u8 {
                            self.voice_id_to_slot[h] = UNMAPPED_SLOT;
                        }
                        if ended_count < 4 {
                            ended_voices[ended_count] = batch.voice_handle[li];
                            ended_count += 1;
                        }
                    }
                }
            }
        }
        (ended_voices, ended_count)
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
#[allow(clippy::too_many_arguments)]
fn resolve_source_frame_idx(
    f0: u32,
    delta: i32,
    start_limit: u32,
    end_limit: u32,
    span: u32,
    is_loop: bool,
    has_looped: bool,
) -> u32 {
    if delta >= 0 {
        let idx = f0.saturating_add(delta as u32);
        if idx < end_limit {
            idx
        } else if is_loop {
            start_limit + ((idx - start_limit) % span)
        } else {
            end_limit.saturating_sub(1)
        }
    } else {
        let back = (-delta) as u32;
        if f0 >= start_limit.saturating_add(back) {
            f0 - back
        } else if is_loop && has_looped {
            let dist = start_limit.saturating_add(back) - f0;
            let rem = dist % span;
            if rem == 0 {
                start_limit
            } else {
                end_limit - rem
            }
        } else {
            f0.saturating_sub(back)
        }
    }
}

#[inline(always)]
#[allow(clippy::too_many_arguments)]
fn sample_linear_mono_offset(
    slab: &SampleSlab,
    entry: &AssetEntry,
    f0: u32,
    frac: f32,
    rel_offset: f32,
    start_limit: u32,
    end_limit: u32,
    span: u32,
    is_loop: bool,
    has_looped: bool,
    cache: &mut ImaAdpcmBlockCache,
) -> f32 {
    let sum = frac + rel_offset;
    let floor_i = if sum >= 0.0 {
        sum as i32
    } else {
        let t = sum as i32;
        if (t as f32) > sum {
            t - 1
        } else {
            t
        }
    };
    let t = sum - (floor_i as f32);
    let i0 = resolve_source_frame_idx(
        f0,
        floor_i,
        start_limit,
        end_limit,
        span,
        is_loop,
        has_looped,
    );
    let i1 = resolve_source_frame_idx(
        f0,
        floor_i + 1,
        start_limit,
        end_limit,
        span,
        is_loop,
        has_looped,
    );
    let s0 = fetch_asset_frame_mono_cached(slab, entry, i0, cache);
    let s1 = fetch_asset_frame_mono_cached(slab, entry, i1, cache);
    s0 + t * (s1 - s0)
}

#[inline(always)]
#[allow(clippy::too_many_arguments)]
fn sample_linear_stereo_offset(
    slab: &SampleSlab,
    entry: &AssetEntry,
    f0: u32,
    frac: f32,
    rel_offset: f32,
    start_limit: u32,
    end_limit: u32,
    span: u32,
    is_loop: bool,
    has_looped: bool,
    cache: &mut ImaAdpcmBlockCache,
) -> (f32, f32) {
    let sum = frac + rel_offset;
    let floor_i = if sum >= 0.0 {
        sum as i32
    } else {
        let t = sum as i32;
        if (t as f32) > sum {
            t - 1
        } else {
            t
        }
    };
    let t = sum - (floor_i as f32);
    let i0 = resolve_source_frame_idx(
        f0,
        floor_i,
        start_limit,
        end_limit,
        span,
        is_loop,
        has_looped,
    );
    let i1 = resolve_source_frame_idx(
        f0,
        floor_i + 1,
        start_limit,
        end_limit,
        span,
        is_loop,
        has_looped,
    );
    let (l0, r0) = fetch_asset_frame_stereo_cached(slab, entry, i0, cache);
    let (l1, r1) = fetch_asset_frame_stereo_cached(slab, entry, i1, cache);
    (l0 + t * (l1 - l0), r0 + t * (r1 - r0))
}

// Normalized symmetric Hann window weights `w[k] = 0.5*(1 + cos(pi*(2*(k+0.5)/K - 1))) / sum`
// over `[-step, +step]`: `-15.4 dB @ 0.75*fs_out`, exact null at `1.0*fs_out`, zero grating lobes!
const HANN4_OFFS: [f32; 4] = [-0.75, -0.25, 0.25, 0.75];
const HANN4_W: [f32; 4] = [0.073_223_3, 0.426_776_7, 0.426_776_7, 0.073_223_3];

const HANN8_OFFS: [f32; 8] = [-0.875, -0.625, -0.375, -0.125, 0.125, 0.375, 0.625, 0.875];
const HANN8_W: [f32; 8] = [
    0.009_516_4,
    0.077_163_9,
    0.172_836_1,
    0.240_483_6,
    0.240_483_6,
    0.172_836_1,
    0.077_163_9,
    0.009_516_4,
];

const HANN16_OFFS: [f32; 16] = [
    -0.9375, -0.8125, -0.6875, -0.5625, -0.4375, -0.3125, -0.1875, -0.0625, 0.0625, 0.1875, 0.3125,
    0.4375, 0.5625, 0.6875, 0.8125, 0.9375,
];
const HANN16_W: [f32; 16] = [
    0.001_201_0,
    0.010_529_8,
    0.027_747_4,
    0.050_307_0,
    0.074_693_0,
    0.097_252_6,
    0.114_470_2,
    0.123_799,
    0.123_799,
    0.114_470_2,
    0.097_252_6,
    0.074_693_0,
    0.050_307_0,
    0.027_747_4,
    0.010_529_8,
    0.001_201_0,
];

const HANN24_OFFS: [f32; 24] = [
    -23.0 / 24.0,
    -21.0 / 24.0,
    -19.0 / 24.0,
    -17.0 / 24.0,
    -15.0 / 24.0,
    -13.0 / 24.0,
    -11.0 / 24.0,
    -9.0 / 24.0,
    -7.0 / 24.0,
    -5.0 / 24.0,
    -3.0 / 24.0,
    -1.0 / 24.0,
    1.0 / 24.0,
    3.0 / 24.0,
    5.0 / 24.0,
    7.0 / 24.0,
    9.0 / 24.0,
    11.0 / 24.0,
    13.0 / 24.0,
    15.0 / 24.0,
    17.0 / 24.0,
    19.0 / 24.0,
    21.0 / 24.0,
    23.0 / 24.0,
];
const HANN24_W: [f32; 24] = [
    0.000_356_7,
    0.003_173_8,
    0.008_613_3,
    0.016_307_3,
    0.025_726_0,
    0.036_228_9,
    0.047_104_4,
    0.057_607_3,
    0.067_026_0,
    0.074_720_0,
    0.080_159_5,
    0.082_976_6,
    0.082_976_6,
    0.080_159_5,
    0.074_720_0,
    0.067_026_0,
    0.057_607_3,
    0.047_104_4,
    0.036_228_9,
    0.025_726_0,
    0.016_307_3,
    0.008_613_3,
    0.003_173_8,
    0.000_356_7,
];

#[inline(always)]
fn round_offset_i32(x: f32) -> i32 {
    if x >= 0.0 {
        (x + 0.5) as i32
    } else {
        (x - 0.5) as i32
    }
}

/// Source-domain Hann-weighted multi-tap pre-decimation anti-aliasing for `step_ratio > 1.05`
/// (mono / 3D path). Smoothly blends from Catmull-Rom over `1.05..1.50` (eliminating HF timbre
/// steps), scales from 4 -> 8 linear taps (`1.05..6.0`) to 16/24 nearest taps (`6.0..16.0`),
/// suppressing `-15.4 dB @ 0.75*fs_out`, exact null at `fs_out`, and eliminating grating lobes
/// across the full `step_ratio <= 16.0` range.
#[inline(never)]
#[allow(clippy::too_many_arguments)]
fn fetch_decimated_mono(
    slab: &SampleSlab,
    entry: &AssetEntry,
    f0: u32,
    frac: f32,
    step: f32,
    start_limit: u32,
    end_limit: u32,
    span: u32,
    is_loop: bool,
    has_looped: bool,
    cache: &mut ImaAdpcmBlockCache,
) -> f32 {
    if step <= 2.5 {
        let mut dec = 0.0f32;
        for k in 0..4 {
            let s = sample_linear_mono_offset(
                slab,
                entry,
                f0,
                frac,
                HANN4_OFFS[k] * step,
                start_limit,
                end_limit,
                span,
                is_loop,
                has_looped,
                cache,
            );
            dec += HANN4_W[k] * s;
        }
        if step < 1.5 {
            let blend = (step - 1.05) * (1.0 / 0.45);
            let fm1 =
                resolve_source_frame_idx(f0, -1, start_limit, end_limit, span, is_loop, has_looped);
            let f1 =
                resolve_source_frame_idx(f0, 1, start_limit, end_limit, span, is_loop, has_looped);
            let f2 =
                resolve_source_frame_idx(f0, 2, start_limit, end_limit, span, is_loop, has_looped);
            let cr = catmull_rom(
                fetch_asset_frame_mono_cached(slab, entry, fm1, cache),
                fetch_asset_frame_mono_cached(slab, entry, f0, cache),
                fetch_asset_frame_mono_cached(slab, entry, f1, cache),
                fetch_asset_frame_mono_cached(slab, entry, f2, cache),
                frac,
            );
            cr + blend * (dec - cr)
        } else {
            dec
        }
    } else if step <= 6.0 {
        let mut acc = 0.0f32;
        for k in 0..8 {
            let s = sample_linear_mono_offset(
                slab,
                entry,
                f0,
                frac,
                HANN8_OFFS[k] * step,
                start_limit,
                end_limit,
                span,
                is_loop,
                has_looped,
                cache,
            );
            acc += HANN8_W[k] * s;
        }
        acc
    } else if step <= 12.0 {
        let mut acc = 0.0f32;
        for k in 0..16 {
            let delta = round_offset_i32(frac + HANN16_OFFS[k] * step);
            let idx = resolve_source_frame_idx(
                f0,
                delta,
                start_limit,
                end_limit,
                span,
                is_loop,
                has_looped,
            );
            acc += HANN16_W[k] * fetch_asset_frame_mono_cached(slab, entry, idx, cache);
        }
        acc
    } else {
        let mut acc = 0.0f32;
        for k in 0..24 {
            let delta = round_offset_i32(frac + HANN24_OFFS[k] * step);
            let idx = resolve_source_frame_idx(
                f0,
                delta,
                start_limit,
                end_limit,
                span,
                is_loop,
                has_looped,
            );
            acc += HANN24_W[k] * fetch_asset_frame_mono_cached(slab, entry, idx, cache);
        }
        acc
    }
}

/// Source-domain Hann-weighted multi-tap pre-decimation anti-aliasing for `step_ratio > 1.05`
/// (2D stereo path).
#[inline(never)]
#[allow(clippy::too_many_arguments)]
fn fetch_decimated_stereo(
    slab: &SampleSlab,
    entry: &AssetEntry,
    f0: u32,
    frac: f32,
    step: f32,
    start_limit: u32,
    end_limit: u32,
    span: u32,
    is_loop: bool,
    has_looped: bool,
    cache: &mut ImaAdpcmBlockCache,
) -> (f32, f32) {
    if step <= 2.5 {
        let mut dec_l = 0.0f32;
        let mut dec_r = 0.0f32;
        for k in 0..4 {
            let (sl, sr) = sample_linear_stereo_offset(
                slab,
                entry,
                f0,
                frac,
                HANN4_OFFS[k] * step,
                start_limit,
                end_limit,
                span,
                is_loop,
                has_looped,
                cache,
            );
            dec_l += HANN4_W[k] * sl;
            dec_r += HANN4_W[k] * sr;
        }
        if step < 1.5 {
            let blend = (step - 1.05) * (1.0 / 0.45);
            let fm1 =
                resolve_source_frame_idx(f0, -1, start_limit, end_limit, span, is_loop, has_looped);
            let f1 =
                resolve_source_frame_idx(f0, 1, start_limit, end_limit, span, is_loop, has_looped);
            let f2 =
                resolve_source_frame_idx(f0, 2, start_limit, end_limit, span, is_loop, has_looped);
            let (l0, r0) = fetch_asset_frame_stereo_cached(slab, entry, fm1, cache);
            let (l1, r1) = fetch_asset_frame_stereo_cached(slab, entry, f0, cache);
            let (l2, r2) = fetch_asset_frame_stereo_cached(slab, entry, f1, cache);
            let (l3, r3) = fetch_asset_frame_stereo_cached(slab, entry, f2, cache);
            let cr_l = catmull_rom(l0, l1, l2, l3, frac);
            let cr_r = catmull_rom(r0, r1, r2, r3, frac);
            (cr_l + blend * (dec_l - cr_l), cr_r + blend * (dec_r - cr_r))
        } else {
            (dec_l, dec_r)
        }
    } else if step <= 6.0 {
        let mut acc_l = 0.0f32;
        let mut acc_r = 0.0f32;
        for k in 0..8 {
            let (sl, sr) = sample_linear_stereo_offset(
                slab,
                entry,
                f0,
                frac,
                HANN8_OFFS[k] * step,
                start_limit,
                end_limit,
                span,
                is_loop,
                has_looped,
                cache,
            );
            acc_l += HANN8_W[k] * sl;
            acc_r += HANN8_W[k] * sr;
        }
        (acc_l, acc_r)
    } else if step <= 12.0 {
        let mut acc_l = 0.0f32;
        let mut acc_r = 0.0f32;
        for k in 0..16 {
            let delta = round_offset_i32(frac + HANN16_OFFS[k] * step);
            let idx = resolve_source_frame_idx(
                f0,
                delta,
                start_limit,
                end_limit,
                span,
                is_loop,
                has_looped,
            );
            let (sl, sr) = fetch_asset_frame_stereo_cached(slab, entry, idx, cache);
            acc_l += HANN16_W[k] * sl;
            acc_r += HANN16_W[k] * sr;
        }
        (acc_l, acc_r)
    } else {
        let mut acc_l = 0.0f32;
        let mut acc_r = 0.0f32;
        for k in 0..24 {
            let delta = round_offset_i32(frac + HANN24_OFFS[k] * step);
            let idx = resolve_source_frame_idx(
                f0,
                delta,
                start_limit,
                end_limit,
                span,
                is_loop,
                has_looped,
            );
            let (sl, sr) = fetch_asset_frame_stereo_cached(slab, entry, idx, cache);
            acc_l += HANN24_W[k] * sl;
            acc_r += HANN24_W[k] * sr;
        }
        (acc_l, acc_r)
    }
}

/// 4-point centered cubic Lagrange FIR fractional ITD reader on mirrored ring buffer.
///
/// Applies a common `+1.0`-sample base offset to both L & R ears (`d_int >= 1`, `t in [0, 1)`),
/// reading `u[n - (d_int - 1)] .. u[n - (d_int + 2)]` strictly from the upper half (`253..=511`)
/// with zero wrapping, zero recursive IIR feedback state (eliminating Laakso/Välimäki integer-hop
/// click transients AND inner-loop subnormal decay around `delta ≈ 1.0`), and exact group delay!
#[inline(always)]
fn cubic_lagrange_coeffs(delay_samples: f32) -> (usize, f32, f32, f32, f32) {
    let total_d = delay_samples + CUBIC_ITD_BASE_DELAY;
    let d_int = total_d as usize; // >= 1
    let t = total_d - (d_int as f32); // Strictly in [0.0, 1.0)
    let tm1 = t - 1.0;
    let tm2 = t - 2.0;
    let tp1 = t + 1.0;
    let c0 = -t * tm1 * tm2 * (1.0 / 6.0);
    let c1 = tp1 * tm1 * tm2 * 0.5;
    let c2 = -tp1 * t * tm2 * 0.5;
    let c3 = tp1 * t * tm1 * (1.0 / 6.0);
    (d_int, c0, c1, c2, c3)
}

#[inline(always)]
fn eval_cubic_lagrange_itd(
    ring: &[f32; ITD_RING_MIRRORED_LEN],
    write_idx: usize,
    d_int: usize,
    c0: f32,
    c1: f32,
    c2: f32,
    c3: f32,
) -> f32 {
    // `idx0` points to `u[n - (d_int - 1)]` in `[256..=511]`, so `idx0 - 3 >= 253` never wraps!
    let idx0 = ((write_idx + ITD_BUF_LEN - (d_int - 1)) & ITD_BUF_MASK) + ITD_BUF_LEN;
    let y0 = ring[idx0];
    let y1 = ring[idx0 - 1];
    let y2 = ring[idx0 - 2];
    let y3 = ring[idx0 - 3];
    c0 * y0 + c1 * y1 + c2 * y2 + c3 * y3
}

#[inline(always)]
fn read_cubic_lagrange_itd(
    ring: &[f32; ITD_RING_MIRRORED_LEN],
    write_idx: usize,
    delay_samples: f32,
) -> f32 {
    let (d_int, c0, c1, c2, c3) = cubic_lagrange_coeffs(delay_samples);
    eval_cubic_lagrange_itd(ring, write_idx, d_int, c0, c1, c2, c3)
}
