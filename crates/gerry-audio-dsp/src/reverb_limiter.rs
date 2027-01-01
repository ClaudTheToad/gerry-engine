//! 8-Line Householder Stereo FDN Reverb (Jot Per-Line Proportional RT60 & HF Damping,
//! Sample-Rate-Invariant `8..192 kHz` Prime Delays, Balanced Stereo ERs, Cubic Lagrange
//! Quadrature LFO Delay Modulation & 30 Hz DC Blocker), 5-Bus + Master Priority Mixer with
//! SR-Invariant `10 ms` Exponential Faders, Dirty-Gated Broadband Ducking + `2.4 kHz` Spectral
//! Carving, and `1.5 ms` $O(1)$ Sliding-Max ITU-R BS.1770-4 Annex 2 Adaptive (`4×`/`2×`/`1×`)
//! True-Peak Soft-Knee Brickwall Limiter.
//!
//! Scope Note: Implements ITU-R BS.1770-4 Annex 2 true-peak oversampling & brickwall limiting
//! (`4×` for `< 88.2 kHz`, `2×` for `88.2..176.4 kHz`, `1×` for `>= 176.4 kHz`). Annex 1 K-weighting
//! and integrated LUFS loudness metering are intentionally outside the real-time limiter path.

use crate::math::{
    clamp_f32, db_to_linear, fast_cos, fast_exp, fast_exp2, fast_log2, fast_sin, fast_sqrt,
    next_prime,
};
use crate::simd::{sanitize_scalar, F32x4};
use crate::svf::{BusLpfSvf, StereoBellSvf, BUS_LPF_BYPASS_HZ};
use crate::AUDIO_QUANTUM_FRAMES;
use core::f32::consts::TAU;
use gerry_abi::{AUDIO_BUS_COUNT, AUDIO_BUS_MASTER};

pub const NUM_MIX_BUSES: usize = AUDIO_BUS_COUNT;

/// Co-prime base delay lengths in samples @ 48 kHz (`23.27 ms .. 69.35 ms`), scaled to runtime
/// `sample_rate` (`8_000..=192_000 Hz`) and snapped to strictly distinct primes via `next_prime()`.
const FDN_BASE_DELAYS_48K: [usize; 8] = [1117, 1361, 1607, 1931, 2237, 2591, 2953, 3329];
const FDN_LINE_LEN: usize = 16_384; // Power of two >= 3329 * (192000 / 48000) + LFO margin = 13,343
const FDN_LINE_MASK: usize = FDN_LINE_LEN - 1;
const FDN_MAX_SCALED_DELAY: usize = 15_800; // Ensures `next_prime()` always returns a prime < FDN_LINE_LEN - 64

/// Target low-frequency (`DC`) and high-frequency (`8 kHz`) reverberation times (Jot proportional damping).
const FDN_TARGET_RT60_DC_S: f32 = 1.45;
const FDN_TARGET_RT60_HF_S: f32 = 0.48;
const FDN_HF_REF_HZ: f32 = 8_000.0;
const FDN_DC_BLOCK_HZ: f32 = 30.0;
const REVERB_PRE_DELAY_LEN: usize = 32_768; // Covers up to 170 ms @ 192 kHz / 682 ms @ 48 kHz
const REVERB_PRE_DELAY_MASK: usize = REVERB_PRE_DELAY_LEN - 1;

/// `3 * log2(10) = 9.9657843` so `g_i = 10^(-3 * M_i / (RT60 * fs)) = 2^(-9.9657843 * M_i / (RT60 * fs))`.
const THREE_LOG2_10: f32 = 9.965_784;
/// Sustained input / tail silence bypass threshold: `-96 dBFS` (`10^(-96 / 20)`).
const REVERB_SILENCE_THRESHOLD: f32 = 1.584_893_2e-5;

/// 8-Delay-Line Stereo Feedback Delay Network using an $O(N)$ Orthogonal Householder Matrix
/// (`H_8 = I - (2/8) * 1 * 1^T`), Jot per-line proportional RT60 & HF damping, orthogonal
/// alternating input injection, balanced stereo early reflections (`L: 11/19 ms`, `R: 13/17 ms`),
/// subtle quadrature LFO delay modulation (`0.67 / 1.07 Hz`) on lines `4..=7`, and 30 Hz DC blockers.
#[repr(C, align(64))]
pub struct HouseholderFdnReverb8 {
    lines: [[f32; FDN_LINE_LEN]; 8],
    pre_delay_ring: [f32; REVERB_PRE_DELAY_LEN],
    pre_delay_write_pos: usize,
    delays: [usize; 8],
    feedback_a: [f32; 4],
    feedback_b: [f32; 4],
    damp_a: [f32; 4],
    damp_b: [f32; 4],
    one_minus_damp_a: [f32; 4],
    one_minus_damp_b: [f32; 4],
    feedback_a_target: [f32; 4],
    feedback_b_target: [f32; 4],
    damp_a_target: [f32; 4],
    damp_b_target: [f32; 4],
    lp_state_a: [f32; 4],
    lp_state_b: [f32; 4],
    write_pos: usize,
    sample_rate_hz: f32,
    rt60_dc_s: f32,
    rt60_hf_s: f32,
    return_gain_curr: f32,
    return_gain_target: f32,
    return_gain_alpha: f32,
    pre_delay_samples_curr: f32,
    pre_delay_samples_target: f32,
    pre_delay_alpha: f32,
    coeff_alpha: f32,
    coeffs_dirty: bool,
    dc_r: f32,
    dc_in_x: f32,
    dc_in_y: f32,
    dc_x_l: f32,
    dc_y_l: f32,
    dc_x_r: f32,
    dc_y_r: f32,
    // Balanced stereo early reflections: L (11 ms / 19 ms) and R (13 ms / 17 ms) -> 15 ms mean each!
    er_tap_l1: usize,
    er_tap_l2: usize,
    er_tap_r1: usize,
    er_tap_r2: usize,
    // Quadrature LFO phasors updated once per 16-sample sub-quantum (breaks metallic eigenmodes)
    lfo1_c: f32,
    lfo1_s: f32,
    lfo1_dc: f32,
    lfo1_ds: f32,
    lfo2_c: f32,
    lfo2_s: f32,
    lfo2_dc: f32,
    lfo2_ds: f32,
    lfo_depth_samples: f32,
    silence_bypass: bool,
    silent_quanta: u32,
}

impl HouseholderFdnReverb8 {
    /// Strictly all-zero `.bss` constructor (call `init(sr)` before processing).
    pub const fn zeroed() -> Self {
        Self {
            lines: [[0.0; FDN_LINE_LEN]; 8],
            pre_delay_ring: [0.0; REVERB_PRE_DELAY_LEN],
            pre_delay_write_pos: 0,
            delays: [0; 8],
            feedback_a: [0.0; 4],
            feedback_b: [0.0; 4],
            damp_a: [0.0; 4],
            damp_b: [0.0; 4],
            one_minus_damp_a: [0.0; 4],
            one_minus_damp_b: [0.0; 4],
            feedback_a_target: [0.0; 4],
            feedback_b_target: [0.0; 4],
            damp_a_target: [0.0; 4],
            damp_b_target: [0.0; 4],
            lp_state_a: [0.0; 4],
            lp_state_b: [0.0; 4],
            write_pos: 0,
            sample_rate_hz: 0.0,
            rt60_dc_s: 0.0,
            rt60_hf_s: 0.0,
            return_gain_curr: 0.0,
            return_gain_target: 0.0,
            return_gain_alpha: 0.0,
            pre_delay_samples_curr: 0.0,
            pre_delay_samples_target: 0.0,
            pre_delay_alpha: 0.0,
            coeff_alpha: 0.0,
            coeffs_dirty: false,
            dc_r: 0.0,
            dc_in_x: 0.0,
            dc_in_y: 0.0,
            dc_x_l: 0.0,
            dc_y_l: 0.0,
            dc_x_r: 0.0,
            dc_y_r: 0.0,
            er_tap_l1: 0,
            er_tap_l2: 0,
            er_tap_r1: 0,
            er_tap_r2: 0,
            lfo1_c: 0.0,
            lfo1_s: 0.0,
            lfo1_dc: 0.0,
            lfo1_ds: 0.0,
            lfo2_c: 0.0,
            lfo2_s: 0.0,
            lfo2_dc: 0.0,
            lfo2_ds: 0.0,
            lfo_depth_samples: 0.0,
            silence_bypass: false,
            silent_quanta: 0,
        }
    }

    pub fn init(&mut self, sample_rate_hz: f32) {
        let sr = clamp_f32(sample_rate_hz, 8_000.0, 192_000.0);
        let scale = sr / 48_000.0;
        self.sample_rate_hz = sr;
        self.rt60_dc_s = FDN_TARGET_RT60_DC_S;
        self.rt60_hf_s = FDN_TARGET_RT60_HF_S;
        self.return_gain_curr = 1.0;
        self.return_gain_target = 1.0;
        self.return_gain_alpha = 1.0;
        self.pre_delay_samples_curr = 0.0;
        self.pre_delay_samples_target = 0.0;
        self.pre_delay_alpha = 1.0;
        self.coeff_alpha = 1.0;
        self.coeffs_dirty = false;
        self.pre_delay_write_pos = 0;
        self.pre_delay_ring.fill(0.0);

        let mut prev_prime = 61usize;
        for (i, &base_d) in FDN_BASE_DELAYS_48K.iter().enumerate() {
            let scaled = (((base_d as f32) * scale) as usize)
                .max(prev_prime + 2)
                .min(FDN_MAX_SCALED_DELAY);
            let p = next_prime(scaled);
            self.delays[i] = p;
            prev_prime = p;
            self.lines[i].fill(0.0);
        }

        self.recompute_jot_targets(0.0);

        let inv_sr = 1.0 / sr;
        // Sample-rate-invariant 30 Hz DC blocker pole (`y[n] = x[n] - x[n-1] + r * y[n-1]`)
        self.dc_r = clamp_f32(fast_exp(-TAU * FDN_DC_BLOCK_HZ * inv_sr), 0.90, 0.9995);

        self.lp_state_a = [0.0; 4];
        self.lp_state_b = [0.0; 4];
        self.dc_in_x = 0.0;
        self.dc_in_y = 0.0;
        self.dc_x_l = 0.0;
        self.dc_y_l = 0.0;
        self.dc_x_r = 0.0;
        self.dc_y_r = 0.0;
        self.write_pos = 0;

        // Balanced stereo early reflections: L (11 ms, 19 ms) / R (13 ms, 17 ms) — 15 ms mean each!
        self.er_tap_l1 = ((0.011 * sr) as usize).clamp(32, FDN_LINE_LEN - 32);
        self.er_tap_l2 = ((0.019 * sr) as usize).clamp(48, FDN_LINE_LEN - 32);
        self.er_tap_r1 = ((0.013 * sr) as usize).clamp(36, FDN_LINE_LEN - 32);
        self.er_tap_r2 = ((0.017 * sr) as usize).clamp(44, FDN_LINE_LEN - 32);

        // Quadrature LFO phasors at 0.67 Hz and 1.07 Hz stepped every 16 samples (±4 samples @ 48 kHz)
        let sub_dt = 16.0 * inv_sr;
        self.lfo1_c = 1.0;
        self.lfo1_s = 0.0;
        self.lfo1_dc = fast_cos(TAU * 0.67 * sub_dt);
        self.lfo1_ds = fast_sin(TAU * 0.67 * sub_dt);
        self.lfo2_c = 1.0;
        self.lfo2_s = 0.0;
        self.lfo2_dc = fast_cos(TAU * 1.07 * sub_dt);
        self.lfo2_ds = fast_sin(TAU * 1.07 * sub_dt);
        self.lfo_depth_samples = clamp_f32(4.0 * scale, 0.75, 16.0);
        self.silence_bypass = true;
        self.silent_quanta = 0;
    }

    /// Returns `true` when the FDN reverb tail is actively processing (not in silence bypass).
    #[inline]
    pub const fn is_active(&self) -> bool {
        self.delays[0] != 0 && !self.silence_bypass
    }

    #[cold]
    fn enter_silence_bypass(&mut self) {
        self.silence_bypass = true;
        self.silent_quanta = 0;
        for line in &mut self.lines {
            line.fill(0.0);
        }
        self.pre_delay_ring.fill(0.0);
        self.pre_delay_write_pos = 0;
        self.write_pos = 0;
        self.lp_state_a = [0.0; 4];
        self.lp_state_b = [0.0; 4];
        self.dc_in_x = 0.0;
        self.dc_in_y = 0.0;
        self.dc_x_l = 0.0;
        self.dc_y_l = 0.0;
        self.dc_x_r = 0.0;
        self.dc_y_r = 0.0;
        self.return_gain_curr = self.return_gain_target;
        self.pre_delay_samples_curr = self.pre_delay_samples_target;
        if self.coeffs_dirty {
            for i in 0..4 {
                self.feedback_a[i] = self.feedback_a_target[i];
                self.feedback_b[i] = self.feedback_b_target[i];
                self.damp_a[i] = self.damp_a_target[i];
                self.damp_b[i] = self.damp_b_target[i];
                self.one_minus_damp_a[i] = 1.0 - self.damp_a[i];
                self.one_minus_damp_b[i] = 1.0 - self.damp_b[i];
            }
            self.coeffs_dirty = false;
        }
    }

    /// Returns the runtime-computed delay lengths (for verification / diagnostics).
    #[inline]
    pub fn delay_lengths(&self) -> [usize; 8] {
        self.delays
    }

    #[inline]
    pub fn rt60_dc_s(&self) -> f32 {
        self.rt60_dc_s
    }

    #[inline]
    pub fn rt60_hf_s(&self) -> f32 {
        self.rt60_hf_s
    }

    #[inline]
    pub fn return_gain_target(&self) -> f32 {
        self.return_gain_target
    }

    #[inline]
    pub fn pre_delay_ms(&self) -> f32 {
        if self.sample_rate_hz > 0.0 {
            self.pre_delay_samples_target * (1000.0 / self.sample_rate_hz)
        } else {
            0.0
        }
    }

    /// Updates low-frequency (`DC`) RT60 in seconds (`[0.10, 15.0]`) and recomputes Jot gains.
    #[inline]
    pub fn set_rt60_dc(&mut self, rt60_dc_s: f32, smooth_ms: f32) {
        if !rt60_dc_s.is_finite() || self.delays[0] == 0 {
            return;
        }
        self.rt60_dc_s = clamp_f32(rt60_dc_s, 0.10, 15.0);
        let eff_smooth = if self.silence_bypass { 0.0 } else { smooth_ms };
        self.recompute_jot_targets(eff_smooth);
    }

    /// Updates high-frequency (`8 kHz`) RT60 in seconds (`[0.05, 15.0]`) and recomputes Jot damping.
    #[inline]
    pub fn set_rt60_hf(&mut self, rt60_hf_s: f32, smooth_ms: f32) {
        if !rt60_hf_s.is_finite() || self.delays[0] == 0 {
            return;
        }
        self.rt60_hf_s = clamp_f32(rt60_hf_s, 0.05, 15.0);
        let eff_smooth = if self.silence_bypass { 0.0 } else { smooth_ms };
        self.recompute_jot_targets(eff_smooth);
    }

    /// Updates normalized HF room damping (`0.0 = bright`, `1.0 = dark`), deriving `rt60_hf_s`.
    #[inline]
    pub fn set_damping(&mut self, damping: f32, smooth_ms: f32) {
        if !damping.is_finite() || self.delays[0] == 0 {
            return;
        }
        let d = clamp_f32(damping, 0.0, 1.0);
        self.rt60_hf_s = clamp_f32(self.rt60_dc_s * (1.0 - 0.90 * d), 0.05, self.rt60_dc_s);
        let eff_smooth = if self.silence_bypass { 0.0 } else { smooth_ms };
        self.recompute_jot_targets(eff_smooth);
    }

    /// Updates global stereo FDN reverb wet return gain (`[0.0, 2.0]`).
    #[inline]
    pub fn set_return_gain(&mut self, gain: f32, smooth_ms: f32) {
        if !gain.is_finite() || self.sample_rate_hz <= 0.0 {
            return;
        }
        self.return_gain_target = clamp_f32(gain, 0.0, 2.0);
        if self.silence_bypass || !smooth_ms.is_finite() || smooth_ms <= 0.0 {
            self.return_gain_curr = self.return_gain_target;
            self.return_gain_alpha = 1.0;
        } else {
            let tau_s = clamp_f32(smooth_ms, 0.5, 5_000.0) * 0.001;
            self.return_gain_alpha = 1.0 - fast_exp(-1.0 / (tau_s * self.sample_rate_hz));
        }
    }

    /// Updates FDN reverb input pre-delay in milliseconds (`[0.0, 150.0] ms`).
    #[inline]
    pub fn set_pre_delay_ms(&mut self, ms: f32, smooth_ms: f32) {
        if !ms.is_finite() || self.sample_rate_hz <= 0.0 {
            return;
        }
        let clamped_ms = clamp_f32(ms, 0.0, 150.0);
        let max_samples = (REVERB_PRE_DELAY_LEN - 8) as f32;
        self.pre_delay_samples_target =
            clamp_f32(clamped_ms * 0.001 * self.sample_rate_hz, 0.0, max_samples);
        if self.silence_bypass || !smooth_ms.is_finite() || smooth_ms <= 0.0 {
            self.pre_delay_samples_curr = self.pre_delay_samples_target;
            self.pre_delay_alpha = 1.0;
        } else {
            let tau_s = clamp_f32(smooth_ms, 0.5, 5_000.0) * 0.001;
            self.pre_delay_alpha = 1.0 - fast_exp(-16.0 / (tau_s * self.sample_rate_hz));
        }
    }

    fn recompute_jot_targets(&mut self, smooth_ms: f32) {
        let sr = clamp_f32(self.sample_rate_hz, 8_000.0, 192_000.0);
        let inv_sr = 1.0 / sr;
        let rt60_dc = clamp_f32(self.rt60_dc_s, 0.10, 15.0);
        let rt60_hf = clamp_f32(self.rt60_hf_s, 0.05, rt60_dc);
        let inv_rt60_dc_sr = inv_sr / rt60_dc;
        let hf_rate_diff = ((1.0 / rt60_hf) - (1.0 / rt60_dc)).max(0.0);
        let ref_hz = FDN_HF_REF_HZ.min(0.42 * sr);
        let w_ref = TAU * ref_hz * inv_sr;
        let cos_w = fast_cos(w_ref);
        let lagrange_mid = (1.125 * fast_cos(0.5 * w_ref) - 0.125 * fast_cos(1.5 * w_ref)).abs();
        let mod_interp_rms = clamp_f32(
            fast_sqrt(0.5 * (1.0 + lagrange_mid * lagrange_mid)),
            0.35,
            1.0,
        );

        let compute_line_params = |delay_samples: usize, is_modulated: bool| -> (f32, f32) {
            let m = delay_samples as f32;
            let g_dc = clamp_f32(fast_exp2(-THREE_LOG2_10 * m * inv_rt60_dc_sr), 0.1, 0.99);
            let tau_s = m * inv_sr;
            let mut r_hf = fast_exp2(-THREE_LOG2_10 * tau_s * hf_rate_diff);
            if is_modulated {
                r_hf /= mod_interp_rms;
            }
            let r_hf = clamp_f32(r_hf, 0.08, 0.995);
            let r2 = r_hf * r_hf;
            let c = (1.0 - r2 * cos_w) / (1.0 - r2);
            let b = clamp_f32(c - fast_sqrt((c * c - 1.0).max(0.0)), 0.001, 0.95);
            (g_dc, b)
        };

        for i in 0..4 {
            let (ga, ba) = compute_line_params(self.delays[i], false);
            self.feedback_a_target[i] = ga;
            self.damp_a_target[i] = ba;

            let (gb, bb) = compute_line_params(self.delays[i + 4], true);
            self.feedback_b_target[i] = gb;
            self.damp_b_target[i] = bb;
        }

        if !smooth_ms.is_finite() || smooth_ms <= 0.0 {
            self.feedback_a = self.feedback_a_target;
            self.feedback_b = self.feedback_b_target;
            self.damp_a = self.damp_a_target;
            self.damp_b = self.damp_b_target;
            for i in 0..4 {
                self.one_minus_damp_a[i] = 1.0 - self.damp_a[i];
                self.one_minus_damp_b[i] = 1.0 - self.damp_b[i];
            }
            self.coeff_alpha = 1.0;
            self.coeffs_dirty = false;
        } else {
            let tau_s = clamp_f32(smooth_ms, 0.5, 5_000.0) * 0.001;
            self.coeff_alpha = 1.0 - fast_exp(-16.0 / (tau_s * sr));
            self.coeffs_dirty = true;
        }
    }

    /// Reads fractional delayed sample from `line` using 4-point cubic Lagrange interpolation
    /// (zero IIR state, ~13× lower HF droop than linear interpolation on modulated lines `4..=7`).
    #[inline(always)]
    fn read_modulated_line(line: &[f32; FDN_LINE_LEN], write_pos: usize, delay_f: f32) -> f32 {
        let d_int = delay_f as usize;
        let t = delay_f - (d_int as f32);
        let im1 = write_pos.wrapping_sub(d_int.wrapping_sub(1)) & FDN_LINE_MASK;
        let i0 = write_pos.wrapping_sub(d_int) & FDN_LINE_MASK;
        let i1 = i0.wrapping_sub(1) & FDN_LINE_MASK;
        let i2 = i0.wrapping_sub(2) & FDN_LINE_MASK;

        let y0 = line[im1];
        let y1 = line[i0];
        let y2 = line[i1];
        let y3 = line[i2];

        let tm1 = t - 1.0;
        let tm2 = t - 2.0;
        let tp1 = t + 1.0;
        let c0 = -t * tm1 * tm2 * (1.0 / 6.0);
        let c1 = tp1 * tm1 * tm2 * 0.5;
        let c2 = -tp1 * t * tm2 * 0.5;
        let c3 = tp1 * t * tm1 * (1.0 / 6.0);
        c0 * y0 + c1 * y1 + c2 * y2 + c3 * y3
    }

    /// Processes the 128-sample auxiliary reverb send buffer in 8 sub-quanta of 16 samples,
    /// sanitizing every FDN delay write so subnormals/NaN/Inf never enter or persist in delay lines,
    /// and writing 30 Hz DC-blocked decorrelated stereo wet audio into `wet_l` / `wet_r`.
    pub fn process_quantum_128(
        &mut self,
        send_in: &[f32; AUDIO_QUANTUM_FRAMES],
        wet_l: &mut [f32; AUDIO_QUANTUM_FRAMES],
        wet_r: &mut [f32; AUDIO_QUANTUM_FRAMES],
    ) {
        if self.delays[0] == 0 {
            wet_l.fill(0.0);
            wet_r.fill(0.0);
            return;
        }

        let mut max_in = 0.0f32;
        for &s in send_in {
            if s.is_finite() {
                let a = s.abs();
                if a > max_in {
                    max_in = a;
                }
            }
        }

        if self.silence_bypass {
            if max_in <= REVERB_SILENCE_THRESHOLD {
                wet_l.fill(0.0);
                wet_r.fill(0.0);
                return;
            }
            self.silence_bypass = false;
            self.silent_quanta = 0;
        }

        let mut max_raw_wet = 0.0f32;

        let mut fb_a = F32x4::load_array(&self.feedback_a);
        let mut fb_b = F32x4::load_array(&self.feedback_b);
        let mut damp_a = F32x4::load_array(&self.damp_a);
        let mut one_minus_damp_a = F32x4::load_array(&self.one_minus_damp_a);
        let mut damp_b = F32x4::load_array(&self.damp_b);
        let mut one_minus_damp_b = F32x4::load_array(&self.one_minus_damp_b);

        // Orthogonal Hadamard input injection (`r7`: `dot(in_scale, 1) == 0`, `dot(in_scale, signs_l) == 0`,
        // `dot(in_scale, signs_r) == 0`): avoids exciting Householder λ=-1 mode AND balances
        // first-bounce polarity (4+, 4-) symmetrically across BOTH Left and Right ears!
        let in_scale_a = F32x4::new(0.22, -0.22, -0.22, 0.22);
        let in_scale_b = F32x4::new(-0.22, 0.22, 0.22, -0.22);
        let dc_r = self.dc_r;

        let mut lp_a = F32x4::load_array(&self.lp_state_a);
        let mut lp_b = F32x4::load_array(&self.lp_state_b);
        let mut dc_in_x = self.dc_in_x;
        let mut dc_in_y = self.dc_in_y;
        let mut dc_x_l = self.dc_x_l;
        let mut dc_y_l = self.dc_y_l;
        let mut dc_x_r = self.dc_x_r;
        let mut dc_y_r = self.dc_y_r;

        // Orthogonal Hadamard sign vectors (`r3` / `r6`) for Hamasaki decorrelated stereo extraction:
        // `dot(signs_l, signs_r) == 0`, `dot(signs_l, in_scale) == 0`, `dot(signs_r, in_scale) == 0`!
        let signs_la = F32x4::new(0.35, -0.35, -0.35, 0.35);
        let signs_lb = F32x4::new(0.35, -0.35, -0.35, 0.35);
        let signs_ra = F32x4::new(0.35, 0.35, -0.35, -0.35);
        let signs_rb = F32x4::new(-0.35, -0.35, 0.35, 0.35);

        let d0 = self.delays[0];
        let d1 = self.delays[1];
        let d2 = self.delays[2];
        let d3 = self.delays[3];
        let d4_base = self.delays[4] as f32;
        let d5_base = self.delays[5] as f32;
        let d6_base = self.delays[6] as f32;
        let d7_base = self.delays[7] as f32;
        let lfo_depth = self.lfo_depth_samples;

        let mut lfo1_c = self.lfo1_c;
        let mut lfo1_s = self.lfo1_s;
        let mut lfo2_c = self.lfo2_c;
        let mut lfo2_s = self.lfo2_s;

        let mut d4_cur = d4_base + lfo_depth * lfo1_c;
        let mut d5_cur = d5_base + lfo_depth * lfo1_s;
        let mut d6_cur = d6_base + lfo_depth * lfo2_c;
        let mut d7_cur = d7_base + lfo_depth * lfo2_s;

        let mut ret_g = self.return_gain_curr;
        let ret_target = self.return_gain_target;
        let ret_alpha = self.return_gain_alpha;
        let ret_moving = (ret_target - ret_g).abs() > 1.0e-5;
        if !ret_moving {
            ret_g = ret_target;
        }

        for sub in 0..8 {
            if self.coeffs_dirty {
                const COEFF_SNAP_EPS: f32 = 1.0e-5;
                let ca = self.coeff_alpha;
                let mut still_dirty = false;
                for i in 0..4 {
                    let mut fa =
                        self.feedback_a[i] + ca * (self.feedback_a_target[i] - self.feedback_a[i]);
                    let mut fb =
                        self.feedback_b[i] + ca * (self.feedback_b_target[i] - self.feedback_b[i]);
                    let mut da = self.damp_a[i] + ca * (self.damp_a_target[i] - self.damp_a[i]);
                    let mut db = self.damp_b[i] + ca * (self.damp_b_target[i] - self.damp_b[i]);
                    if (self.feedback_a_target[i] - fa).abs() <= COEFF_SNAP_EPS
                        && (self.feedback_b_target[i] - fb).abs() <= COEFF_SNAP_EPS
                        && (self.damp_a_target[i] - da).abs() <= COEFF_SNAP_EPS
                        && (self.damp_b_target[i] - db).abs() <= COEFF_SNAP_EPS
                    {
                        fa = self.feedback_a_target[i];
                        fb = self.feedback_b_target[i];
                        da = self.damp_a_target[i];
                        db = self.damp_b_target[i];
                    } else {
                        still_dirty = true;
                    }
                    self.feedback_a[i] = fa;
                    self.feedback_b[i] = fb;
                    self.damp_a[i] = da;
                    self.damp_b[i] = db;
                    self.one_minus_damp_a[i] = 1.0 - da;
                    self.one_minus_damp_b[i] = 1.0 - db;
                }
                self.coeffs_dirty = still_dirty;
                fb_a = F32x4::load_array(&self.feedback_a);
                fb_b = F32x4::load_array(&self.feedback_b);
                damp_a = F32x4::load_array(&self.damp_a);
                one_minus_damp_a = F32x4::load_array(&self.one_minus_damp_a);
                damp_b = F32x4::load_array(&self.damp_b);
                one_minus_damp_b = F32x4::load_array(&self.one_minus_damp_b);
            }

            let pd_target = self.pre_delay_samples_target;
            if (pd_target - self.pre_delay_samples_curr).abs() > 1.0e-3 {
                self.pre_delay_samples_curr +=
                    self.pre_delay_alpha * (pd_target - self.pre_delay_samples_curr);
                if (pd_target - self.pre_delay_samples_curr).abs() <= 1.0e-3 {
                    self.pre_delay_samples_curr = pd_target;
                }
            } else {
                self.pre_delay_samples_curr = pd_target;
            }
            let pd_samples = self.pre_delay_samples_curr;
            let pd_active = pd_samples > 0.01;
            let pd_int = pd_samples as usize;
            let pd_frac = pd_samples - (pd_int as f32);
            // Advance quadrature LFOs once per 16 samples with 1-step Newton unit-circle renormalization
            let nc1 = lfo1_c * self.lfo1_dc - lfo1_s * self.lfo1_ds;
            let ns1 = lfo1_s * self.lfo1_dc + lfo1_c * self.lfo1_ds;
            let ir1 = 1.5 - 0.5 * (nc1 * nc1 + ns1 * ns1);
            lfo1_c = nc1 * ir1;
            lfo1_s = ns1 * ir1;

            let nc2 = lfo2_c * self.lfo2_dc - lfo2_s * self.lfo2_ds;
            let ns2 = lfo2_s * self.lfo2_dc + lfo2_c * self.lfo2_ds;
            let ir2 = 1.5 - 0.5 * (nc2 * nc2 + ns2 * ns2);
            lfo2_c = nc2 * ir2;
            lfo2_s = ns2 * ir2;

            // Linearly ramp modulated delays per sample across the 16-sample sub-quantum (zero fs/16 step sidebands!)
            let d4_target = d4_base + lfo_depth * lfo1_c;
            let d5_target = d5_base + lfo_depth * lfo1_s;
            let d6_target = d6_base + lfo_depth * lfo2_c;
            let d7_target = d7_base + lfo_depth * lfo2_s;
            let dd4 = (d4_target - d4_cur) * (1.0 / 16.0);
            let dd5 = (d5_target - d5_cur) * (1.0 / 16.0);
            let dd6 = (d6_target - d6_cur) * (1.0 / 16.0);
            let dd7 = (d7_target - d7_cur) * (1.0 / 16.0);

            let base_n = sub * 16;
            for s in 0..16 {
                let n = base_n + s;
                let w = self.write_pos;
                d4_cur += dd4;
                d5_cur += dd5;
                d6_cur += dd6;
                d7_cur += dd7;
                let raw_in = sanitize_scalar(send_in[n]);
                let pd_in = if pd_active {
                    let pw = self.pre_delay_write_pos;
                    self.pre_delay_ring[pw] = raw_in;
                    let i0 = pw.wrapping_sub(pd_int) & REVERB_PRE_DELAY_MASK;
                    let i1 = i0.wrapping_sub(1) & REVERB_PRE_DELAY_MASK;
                    let s0 = self.pre_delay_ring[i0];
                    let s1 = self.pre_delay_ring[i1];
                    self.pre_delay_write_pos = (pw + 1) & REVERB_PRE_DELAY_MASK;
                    s0 + pd_frac * (s1 - s0)
                } else {
                    raw_in
                };
                // Input 30 Hz DC blocker eliminates DC offset excitation
                let x_in = pd_in - dc_in_x + dc_r * dc_in_y;
                dc_in_x = pd_in;
                dc_in_y = x_in;

                let y_a = F32x4::new(
                    self.lines[0][w.wrapping_sub(d0) & FDN_LINE_MASK],
                    self.lines[1][w.wrapping_sub(d1) & FDN_LINE_MASK],
                    self.lines[2][w.wrapping_sub(d2) & FDN_LINE_MASK],
                    self.lines[3][w.wrapping_sub(d3) & FDN_LINE_MASK],
                );
                let y_b = F32x4::new(
                    Self::read_modulated_line(&self.lines[4], w, d4_cur),
                    Self::read_modulated_line(&self.lines[5], w, d5_cur),
                    Self::read_modulated_line(&self.lines[6], w, d6_cur),
                    Self::read_modulated_line(&self.lines[7], w, d7_cur),
                );

                // Jot per-line proportional 1-pole HF room absorption
                lp_a = y_a.mul(one_minus_damp_a).add(lp_a.mul(damp_a));
                lp_b = y_b.mul(one_minus_damp_b).add(lp_b.mul(damp_b));

                // 8x8 Orthogonal Householder reflection: `H_8 * v = v - (2/8) * sum(v)`
                let two_over_n_sum = (lp_a.horizontal_sum() + lp_b.horizontal_sum()) * 0.25;
                let reflect = F32x4::splat(two_over_n_sum);
                let x_vec = F32x4::splat(x_in);

                // Sanitize BEFORE storing into `self.lines` so zero subnormals ever enter delay lines!
                let next_a = lp_a
                    .sub(reflect)
                    .mul(fb_a)
                    .add(x_vec.mul(in_scale_a))
                    .sanitize();
                let next_b = lp_b
                    .sub(reflect)
                    .mul(fb_b)
                    .add(x_vec.mul(in_scale_b))
                    .sanitize();

                let na = next_a.to_array();
                let nb = next_b.to_array();
                self.lines[0][w] = na[0];
                self.lines[1][w] = na[1];
                self.lines[2][w] = na[2];
                self.lines[3][w] = na[3];
                self.lines[4][w] = nb[0];
                self.lines[5][w] = nb[1];
                self.lines[6][w] = nb[2];
                self.lines[7][w] = nb[3];

                // Balanced stereo early reflections: L (11/19 ms) & R (13/17 ms) -> symmetric 15 ms mean
                // Signs match `in_scale_a = (+, -, -, +)` so all ER impulses share positive polarity.
                let er_l = (self.lines[0][w.wrapping_sub(self.er_tap_l1) & FDN_LINE_MASK]
                    - self.lines[2][w.wrapping_sub(self.er_tap_l2) & FDN_LINE_MASK])
                    * 0.14;
                let er_r = (-self.lines[1][w.wrapping_sub(self.er_tap_r1) & FDN_LINE_MASK]
                    + self.lines[3][w.wrapping_sub(self.er_tap_r2) & FDN_LINE_MASK])
                    * 0.14;

                let raw_l = er_l + y_a.mul(signs_la).add(y_b.mul(signs_lb)).horizontal_sum();
                let raw_r = er_r + y_a.mul(signs_ra).add(y_b.mul(signs_rb)).horizontal_sum();

                // 1st-order 30 Hz output DC blocker: `y[n] = x[n] - x[n-1] + r * y[n-1]`
                let blk_l = raw_l - dc_x_l + dc_r * dc_y_l;
                dc_x_l = raw_l;
                dc_y_l = blk_l;

                let blk_r = raw_r - dc_x_r + dc_r * dc_y_r;
                dc_x_r = raw_r;
                dc_y_r = blk_r;

                let raw_peak = blk_l.abs().max(blk_r.abs());
                if raw_peak > max_raw_wet {
                    max_raw_wet = raw_peak;
                }

                if ret_moving {
                    ret_g += ret_alpha * (ret_target - ret_g);
                }
                wet_l[n] = blk_l * ret_g;
                wet_r[n] = blk_r * ret_g;

                self.write_pos = (w + 1) & FDN_LINE_MASK;
            }

            // 16-sample sub-quantum subnormal/NaN/Inf flush on persistent FDN & DC blocker states
            lp_a = lp_a.sanitize();
            lp_b = lp_b.sanitize();
            dc_in_x = sanitize_scalar(dc_in_x);
            dc_in_y = sanitize_scalar(dc_in_y);
            dc_x_l = sanitize_scalar(dc_x_l);
            dc_y_l = sanitize_scalar(dc_y_l);
            dc_x_r = sanitize_scalar(dc_x_r);
            dc_y_r = sanitize_scalar(dc_y_r);
        }

        lp_a.store_array(&mut self.lp_state_a);
        lp_b.store_array(&mut self.lp_state_b);
        self.dc_in_x = dc_in_x;
        self.dc_in_y = dc_in_y;
        self.dc_x_l = dc_x_l;
        self.dc_y_l = dc_y_l;
        self.dc_x_r = dc_x_r;
        self.dc_y_r = dc_y_r;
        self.lfo1_c = lfo1_c;
        self.lfo1_s = lfo1_s;
        self.lfo2_c = lfo2_c;
        self.lfo2_s = lfo2_s;
        self.return_gain_curr = if (ret_target - ret_g).abs() <= 1.0e-5 {
            ret_target
        } else {
            sanitize_scalar(ret_g)
        };

        if max_in <= REVERB_SILENCE_THRESHOLD {
            let mut state_peak = max_raw_wet
                .max(dc_in_y.abs())
                .max(dc_y_l.abs())
                .max(dc_y_r.abs());
            for &v in &self.lp_state_a {
                state_peak = state_peak.max(v.abs());
            }
            for &v in &self.lp_state_b {
                state_peak = state_peak.max(v.abs());
            }
            if state_peak <= REVERB_SILENCE_THRESHOLD {
                let pd_quanta = (self
                    .pre_delay_samples_curr
                    .max(self.pre_delay_samples_target) as usize)
                    .div_ceil(AUDIO_QUANTUM_FRAMES);
                let fdn_quanta = self.delays[7].div_ceil(AUDIO_QUANTUM_FRAMES);
                let exhaust_quanta = (pd_quanta + fdn_quanta + 8) as u32;
                self.silent_quanta = self.silent_quanta.saturating_add(1);
                if self.silent_quanta >= exhaust_quanta {
                    self.enter_silence_bypass();
                }
            } else {
                self.silent_quanta = 0;
            }
        } else {
            self.silent_quanta = 0;
        }
    }
}

/// 5-Bus + Dedicated Master Priority Mixer (`P0 Dialogue > P1 Critical > P2 Combat > P3 Music > P4 Ambience`)
/// with Dirty-Gated Broadband Ducking (`P0+P1 -> P3, P4`) and Dynamic `2.4 kHz` Spectral Carving (`P0 -> P2`).
#[repr(C, align(64))]
pub struct PriorityBusMixer5 {
    pub bus_l: [[f32; AUDIO_QUANTUM_FRAMES]; NUM_MIX_BUSES],
    pub bus_r: [[f32; AUDIO_QUANTUM_FRAMES]; NUM_MIX_BUSES],
    pub bus_rev: [[f32; AUDIO_QUANTUM_FRAMES]; NUM_MIX_BUSES],
    pub reverb_send: [f32; AUDIO_QUANTUM_FRAMES],
    pub bus_gain_curr: [f32; NUM_MIX_BUSES],
    pub bus_gain_target: [f32; NUM_MIX_BUSES],
    pub master_gain_curr: f32,
    pub master_gain_target: f32,
    duck_env_broadband: f32,
    duck_env_dialogue: f32,
    duck_depth_db: f32,
    duck_carve_db: f32,
    broad_attack_coeff: f32,
    broad_release_coeff: f32,
    vo_attack_coeff: f32,
    vo_release_coeff: f32,
    fader_smooth_alpha: f32,
    inv_sample_rate: f32,
    sample_rate_hz: f32,
    max_lpf_fc_hz: f32,
    bus_lpf_active_mask: u8,
    combat_notch_svf: StereoBellSvf,
    bus_lpf: [BusLpfSvf; NUM_MIX_BUSES],
}

impl PriorityBusMixer5 {
    /// Strictly all-zero `.bss` constructor (call `init(sr)` before processing).
    pub const fn zeroed() -> Self {
        Self {
            bus_l: [[0.0; AUDIO_QUANTUM_FRAMES]; NUM_MIX_BUSES],
            bus_r: [[0.0; AUDIO_QUANTUM_FRAMES]; NUM_MIX_BUSES],
            bus_rev: [[0.0; AUDIO_QUANTUM_FRAMES]; NUM_MIX_BUSES],
            reverb_send: [0.0; AUDIO_QUANTUM_FRAMES],
            bus_gain_curr: [0.0; NUM_MIX_BUSES],
            bus_gain_target: [0.0; NUM_MIX_BUSES],
            master_gain_curr: 0.0,
            master_gain_target: 0.0,
            duck_env_broadband: 0.0,
            duck_env_dialogue: 0.0,
            duck_depth_db: 0.0,
            duck_carve_db: 0.0,
            broad_attack_coeff: 0.0,
            broad_release_coeff: 0.0,
            vo_attack_coeff: 0.0,
            vo_release_coeff: 0.0,
            fader_smooth_alpha: 0.0,
            inv_sample_rate: 0.0,
            sample_rate_hz: 0.0,
            max_lpf_fc_hz: 0.0,
            bus_lpf_active_mask: 0,
            combat_notch_svf: StereoBellSvf::new(),
            bus_lpf: [BusLpfSvf::zeroed(); NUM_MIX_BUSES],
        }
    }

    pub fn init(&mut self, sample_rate_hz: f32) {
        let sr = clamp_f32(sample_rate_hz, 8_000.0, 192_000.0);
        self.sample_rate_hz = sr;
        self.inv_sample_rate = 1.0 / sr;
        self.max_lpf_fc_hz = clamp_f32(0.44 * sr, 2_000.0, 19_999.0);
        self.bus_lpf_active_mask = 0;
        self.bus_gain_curr = [1.0; NUM_MIX_BUSES];
        self.bus_gain_target = [1.0; NUM_MIX_BUSES];
        self.master_gain_curr = 1.0;
        self.master_gain_target = 1.0;
        self.duck_env_broadband = 0.0;
        self.duck_env_dialogue = 0.0;
        self.duck_depth_db = -7.5;
        self.duck_carve_db = -4.5;
        // Broadband ducking: Attack = 50 ms, Release = 800 ms
        self.broad_attack_coeff = 1.0 - fast_exp(-1.0 / (0.050 * sr));
        self.broad_release_coeff = 1.0 - fast_exp(-1.0 / (0.800 * sr));
        // Spectral carving (`P0 Dialogue -> P2 Combat`): Attack = 15 ms, Release = 250 ms
        self.vo_attack_coeff = 1.0 - fast_exp(-1.0 / (0.015 * sr));
        self.vo_release_coeff = 1.0 - fast_exp(-1.0 / (0.250 * sr));
        // Sample-rate-invariant exponential fader smoother (`tau = 10 ms`, click-free up to 192 kHz!)
        self.fader_smooth_alpha = 1.0 - fast_exp(-1.0 / (0.010 * sr));
        self.combat_notch_svf = StereoBellSvf::new();
        self.combat_notch_svf
            .set_bell(2400.0, 1.2, 0.0, self.inv_sample_rate);
        for lpf in &mut self.bus_lpf {
            lpf.init(sr);
        }
        self.clear_buffers();
    }

    #[inline]
    pub fn set_bus_lpf_hz(&mut self, bus_idx: usize, hz: f32, smooth_ms: f32) {
        if bus_idx >= NUM_MIX_BUSES || self.sample_rate_hz <= 0.0 {
            return;
        }
        self.bus_lpf[bus_idx].set_cutoff_hz(
            hz,
            smooth_ms,
            self.sample_rate_hz,
            self.inv_sample_rate,
            self.max_lpf_fc_hz,
        );
        if self.bus_lpf[bus_idx].is_active() {
            self.bus_lpf_active_mask |= 1u8 << bus_idx;
        } else {
            self.bus_lpf_active_mask &= !(1u8 << bus_idx);
        }
    }

    #[inline]
    pub fn bus_lpf_cutoff_hz(&self, bus_idx: usize) -> f32 {
        if bus_idx < NUM_MIX_BUSES {
            self.bus_lpf[bus_idx].cutoff_hz_target()
        } else {
            BUS_LPF_BYPASS_HZ
        }
    }

    #[inline]
    pub fn duck_depth_db(&self) -> f32 {
        self.duck_depth_db
    }

    #[inline]
    pub fn duck_carve_db(&self) -> f32 {
        self.duck_carve_db
    }

    /// Sets broadband Music/Ambience ducking attenuation depth (`[-48.0, 0.0] dB`; positive inputs negated).
    #[inline]
    pub fn set_duck_depth_db(&mut self, db: f32) {
        if !db.is_finite() {
            return;
        }
        let neg_db = if db > 0.0 { -db } else { db };
        self.duck_depth_db = clamp_f32(neg_db, -48.0, 0.0);
    }

    /// Sets broadband ducking attack time in milliseconds (`[1.0, 500.0] ms`).
    #[inline]
    pub fn set_duck_attack_ms(&mut self, ms: f32) {
        if !ms.is_finite() || self.sample_rate_hz <= 0.0 {
            return;
        }
        let s = clamp_f32(ms, 1.0, 500.0) * 0.001;
        self.broad_attack_coeff = 1.0 - fast_exp(-1.0 / (s * self.sample_rate_hz));
    }

    /// Sets broadband ducking release time in milliseconds (`[10.0, 5000.0] ms`).
    #[inline]
    pub fn set_duck_release_ms(&mut self, ms: f32) {
        if !ms.is_finite() || self.sample_rate_hz <= 0.0 {
            return;
        }
        let s = clamp_f32(ms, 10.0, 5_000.0) * 0.001;
        self.broad_release_coeff = 1.0 - fast_exp(-1.0 / (s * self.sample_rate_hz));
    }

    /// Sets `2.4 kHz` Dialogue->Combat spectral carving depth (`[-24.0, 0.0] dB`; positive inputs negated).
    #[inline]
    pub fn set_duck_carve_db(&mut self, db: f32) {
        if !db.is_finite() {
            return;
        }
        let neg_db = if db > 0.0 { -db } else { db };
        self.duck_carve_db = clamp_f32(neg_db, -24.0, 0.0);
    }

    #[inline]
    pub fn clear_buffers(&mut self) {
        for b in 0..NUM_MIX_BUSES {
            self.bus_l[b].fill(0.0);
            self.bus_r[b].fill(0.0);
            self.bus_rev[b].fill(0.0);
        }
        self.reverb_send.fill(0.0);
    }

    /// Sets target linear gain for an individual mix bus (`0..=4`) or dedicated Master (`AUDIO_BUS_MASTER = 5`).
    /// Setting Master never overwrites individual bus gains `0..=4`, preserving mix balance on mute/unmute!
    #[inline]
    pub fn set_bus_gain(&mut self, bus_id: u8, gain_linear: f32) {
        if !gain_linear.is_finite() {
            return;
        }
        let g = clamp_f32(gain_linear, 0.0, 4.0);
        let idx = bus_id as usize;
        if idx < NUM_MIX_BUSES {
            self.bus_gain_target[idx] = g;
        } else if bus_id == AUDIO_BUS_MASTER {
            self.master_gain_target = g;
        }
    }

    #[cold]
    fn apply_bus_lpfs_quantum(&mut self) {
        let mut mask = self.bus_lpf_active_mask;
        for b in 0..NUM_MIX_BUSES {
            if ((mask >> b) & 1) == 0 {
                continue;
            }
            for sub in 0..8 {
                if !self.bus_lpf[b].update_subquantum(self.inv_sample_rate, self.max_lpf_fc_hz) {
                    mask &= !(1u8 << b);
                    break;
                }
                let start = sub * 16;
                let end = start + 16;
                self.bus_lpf[b].process_subquantum_16_dry_rev(
                    &mut self.bus_l[b][start..end],
                    &mut self.bus_r[b][start..end],
                    &mut self.bus_rev[b][start..end],
                );
            }
        }
        self.bus_lpf_active_mask = mask;
    }

    /// Pass 1: Mixes all 5 priority buses with SR-invariant `10 ms` exponential fader smoothing,
    /// `-7.5 dB` Music/Ambience ducking, and `-4.5 dB @ 2.4 kHz` Combat spectral carving into
    /// `dry_l` / `dry_r` AND simultaneously constructs `self.reverb_send` with identical
    /// sample-accurate fader smoothing & P3/P4 ducking (zero 1-quantum lag, click-free up to 192 kHz).
    pub fn mix_buses_and_reverb_send(
        &mut self,
        dry_l: &mut [f32; AUDIO_QUANTUM_FRAMES],
        dry_r: &mut [f32; AUDIO_QUANTUM_FRAMES],
    ) {
        if self.bus_lpf_active_mask != 0 {
            self.apply_bus_lpfs_quantum();
        }

        const FADER_SNAP_EPS: f32 = 1.0e-5;
        let alpha = self.fader_smooth_alpha;
        let t0 = self.bus_gain_target[0];
        let t1 = self.bus_gain_target[1];
        let t2 = self.bus_gain_target[2];
        let t3 = self.bus_gain_target[3];
        let t4 = self.bus_gain_target[4];

        let mut g0 = self.bus_gain_curr[0]; // P0 Dialogue
        let mut g1 = self.bus_gain_curr[1]; // P1 Critical
        let mut g2 = self.bus_gain_curr[2]; // P2 Combat
        let mut g3 = self.bus_gain_curr[3]; // P3 Music
        let mut g4 = self.bus_gain_curr[4]; // P4 Ambience

        let faders_moving = (t0 - g0).abs() > FADER_SNAP_EPS
            || (t1 - g1).abs() > FADER_SNAP_EPS
            || (t2 - g2).abs() > FADER_SNAP_EPS
            || (t3 - g3).abs() > FADER_SNAP_EPS
            || (t4 - g4).abs() > FADER_SNAP_EPS;
        if !faders_moving {
            g0 = t0;
            g1 = t1;
            g2 = t2;
            g3 = t3;
            g4 = t4;
        }

        for sub in 0..8 {
            // Dirty-gated Combat 2.4 kHz spectral-carving bell update every 16 samples
            let vo_drive = if self.duck_env_dialogue > 1.0e-6 {
                clamp_f32(self.duck_env_dialogue * 4.0, 0.0, 1.0)
            } else {
                0.0
            };
            let notch_db = self.duck_carve_db * vo_drive;
            self.combat_notch_svf
                .set_bell(2400.0, 1.2, notch_db, self.inv_sample_rate);
            let notch_active = self.combat_notch_svf.is_active();

            let base_n = sub * 16;
            for s in 0..16 {
                let n = base_n + s;
                if faders_moving {
                    g0 += alpha * (t0 - g0);
                    g1 += alpha * (t1 - g1);
                    g2 += alpha * (t2 - g2);
                    g3 += alpha * (t3 - g3);
                    g4 += alpha * (t4 - g4);
                }

                let c0 = g0;
                let c1 = g1;
                let c2 = g2;
                let c3 = g3;
                let c4 = g4;

                let p0_l = self.bus_l[0][n] * c0;
                let p0_r = self.bus_r[0][n] * c0;
                let p1_l = self.bus_l[1][n] * c1;
                let p1_r = self.bus_r[1][n] * c1;

                // Track P0 Dialogue peak & P0+P1 priority peak
                let vo_peak = p0_l.abs().max(p0_r.abs());
                let pri_peak = vo_peak.max(p1_l.abs().max(p1_r.abs()));

                let vo_c = if vo_peak > self.duck_env_dialogue {
                    self.vo_attack_coeff
                } else {
                    self.vo_release_coeff
                };
                self.duck_env_dialogue += vo_c * (vo_peak - self.duck_env_dialogue);

                let br_c = if pri_peak > self.duck_env_broadband {
                    self.broad_attack_coeff
                } else {
                    self.broad_release_coeff
                };
                self.duck_env_broadband += br_c * (pri_peak - self.duck_env_broadband);

                // Dirty-gated broadband ducking: skip `db_to_linear` when `duck_env_broadband < 1e-6`!
                let duck_gain = if self.duck_env_broadband > 1.0e-6 && self.duck_depth_db < -1.0e-4
                {
                    let duck_amt = clamp_f32(self.duck_env_broadband * 3.0, 0.0, 1.0);
                    db_to_linear(self.duck_depth_db * duck_amt)
                } else {
                    1.0
                };

                // Apply dynamic 2.4 kHz vocal-presence notch to P2 Combat bus (bypassed when unity & idle)
                let raw_c_l = self.bus_l[2][n] * c2;
                let raw_c_r = self.bus_r[2][n] * c2;
                let (p2_l, p2_r) = if notch_active {
                    self.combat_notch_svf
                        .process_stereo_sample(raw_c_l, raw_c_r)
                } else {
                    (raw_c_l, raw_c_r)
                };

                let g3_eff = c3 * duck_gain;
                let g4_eff = c4 * duck_gain;
                let p3_l = self.bus_l[3][n] * g3_eff;
                let p3_r = self.bus_r[3][n] * g3_eff;
                let p4_l = self.bus_l[4][n] * g4_eff;
                let p4_r = self.bus_r[4][n] * g4_eff;

                dry_l[n] = p0_l + p1_l + p2_l + p3_l + p4_l;
                dry_r[n] = p0_r + p1_r + p2_r + p3_r + p4_r;

                // Sample-accurate interpolated reverb send across all 5 buses (including P3/P4 ducking)
                self.reverb_send[n] = self.bus_rev[0][n] * c0
                    + self.bus_rev[1][n] * c1
                    + self.bus_rev[2][n] * c2
                    + self.bus_rev[3][n] * g3_eff
                    + self.bus_rev[4][n] * g4_eff;
            }
            if notch_active {
                self.combat_notch_svf.sanitize_states();
            }
        }

        self.duck_env_dialogue = if self.duck_env_dialogue < 1.0e-7 {
            0.0
        } else {
            sanitize_scalar(self.duck_env_dialogue)
        };
        self.duck_env_broadband = if self.duck_env_broadband < 1.0e-7 {
            0.0
        } else {
            sanitize_scalar(self.duck_env_broadband)
        };
        let snap_fader = |curr: f32, target: f32| -> f32 {
            if (target - curr).abs() <= FADER_SNAP_EPS {
                target
            } else {
                sanitize_scalar(curr)
            }
        };
        self.bus_gain_curr[0] = snap_fader(g0, t0);
        self.bus_gain_curr[1] = snap_fader(g1, t1);
        self.bus_gain_curr[2] = snap_fader(g2, t2);
        self.bus_gain_curr[3] = snap_fader(g3, t3);
        self.bus_gain_curr[4] = snap_fader(g4, t4);
    }

    /// Pass 2: Sums dry priority mix + stereo FDN wet return through the SR-invariant `10 ms`
    /// exponential dedicated Master fader (`AUDIO_BUS_MASTER = 5`, snapping to exact `0.0` when muted!).
    pub fn apply_master_fader(
        &mut self,
        dry_l: &[f32; AUDIO_QUANTUM_FRAMES],
        dry_r: &[f32; AUDIO_QUANTUM_FRAMES],
        reverb_wet_l: &[f32; AUDIO_QUANTUM_FRAMES],
        reverb_wet_r: &[f32; AUDIO_QUANTUM_FRAMES],
        mix_l: &mut [f32; AUDIO_QUANTUM_FRAMES],
        mix_r: &mut [f32; AUDIO_QUANTUM_FRAMES],
    ) {
        const FADER_SNAP_EPS: f32 = 1.0e-5;
        let target = self.master_gain_target;
        let mut mg = self.master_gain_curr;
        if (target - mg).abs() <= FADER_SNAP_EPS {
            mg = target;
            if mg == 0.0 {
                mix_l.fill(0.0);
                mix_r.fill(0.0);
            } else {
                for n in 0..AUDIO_QUANTUM_FRAMES {
                    mix_l[n] = (dry_l[n] + reverb_wet_l[n]) * mg;
                    mix_r[n] = (dry_r[n] + reverb_wet_r[n]) * mg;
                }
            }
            self.master_gain_curr = target;
            return;
        }
        let alpha = self.fader_smooth_alpha;
        for n in 0..AUDIO_QUANTUM_FRAMES {
            mg += alpha * (target - mg);
            mix_l[n] = (dry_l[n] + reverb_wet_l[n]) * mg;
            mix_r[n] = (dry_r[n] + reverb_wet_r[n]) * mg;
        }
        self.master_gain_curr = if (target - mg).abs() <= FADER_SNAP_EPS {
            target
        } else {
            sanitize_scalar(mg)
        };
    }
}

/// Power-of-two lookahead ring size (`512` covers `1.5 ms @ 192 kHz = 288` samples with headroom).
const MAX_LOOKAHEAD_SAMPLES: usize = 512;
const LOOKAHEAD_BUF_MASK: usize = MAX_LOOKAHEAD_SAMPLES - 1;

/// Mirrored ring size (`16 * 2 = 32`) for contiguous 12-tap ITU-R BS.1770-4 SIMD loads without shifts.
const TP_HIST_RING: usize = 16;
const TP_HIST_MASK: usize = TP_HIST_RING - 1;

/// True Ceiling = `-0.30 dBFS` (`10^(-0.30 / 20) = 0.966050879`), preventing DAC/Opus inter-sample overs.
pub const LIMITER_CEILING_LINEAR: f32 = 0.966_050_88;
const LIMITER_KNEE_START_LINEAR: f32 = 0.707_945_78; // -3.0 dBFS soft-knee onset
/// Exact $C^1$ quadratic knee endpoint: `knee_start + 2 * (ceiling - knee_start) = 1.22415598`,
/// guaranteeing slope `1.0` at `knee_start`, slope `0.0` at `knee_end`, and `soft_g <= 1.0` everywhere!
const LIMITER_KNEE_END_LINEAR: f32 =
    LIMITER_KNEE_START_LINEAR + 2.0 * (LIMITER_CEILING_LINEAR - LIMITER_KNEE_START_LINEAR);
const LIMITER_INV_KNEE_WIDTH: f32 = 1.0 / (LIMITER_KNEE_END_LINEAR - LIMITER_KNEE_START_LINEAR);

/// ITU-R BS.1770-4 Annex 2-topology 48-tap 4-phase symmetric equiripple polyphase FIR
/// (12 taps/phase, DC-normalized to exact `1.0000000` per phase, `-49.7 dB` equiripple stopband
/// across `[0.60*fs .. 2.0*fs]`, worst-case 20-phase 16x TP `<= 0.9668` across `fs/4`, `fs/3`, `fs/2.5`).
/// Evaluates `t = +0.125, +0.375, +0.625, +0.875` between `x[n-6]` and `x[n-5]` in `F32x4` SIMD MACs.
const TP_P125_0: [f32; 4] = [-0.001_966_5, 0.006_322_7, -0.015_891_5, 0.035_952_8];
const TP_P125_1: [f32; 4] = [-0.090_324_6, 0.967_119_8, 0.149_146_2, -0.068_549_3];
const TP_P125_2: [f32; 4] = [0.040_148_8, -0.024_120_6, 0.013_662_7, -0.011_500_5];

const TP_P375_0: [f32; 4] = [-0.012_096_8, 0.025_249_7, -0.049_432_3, 0.093_543_1];
const TP_P375_1: [f32; 4] = [-0.194_007_6, 0.780_821_2, 0.472_609_2, -0.168_579_8];
const TP_P375_2: [f32; 4] = [0.088_578_6, -0.049_195_7, 0.026_146_7, -0.013_636_3];

const TP_P625_0: [f32; 4] = [-0.013_636_3, 0.026_146_7, -0.049_195_7, 0.088_578_6];
const TP_P625_1: [f32; 4] = [-0.168_579_8, 0.472_609_2, 0.780_821_2, -0.194_007_6];
const TP_P625_2: [f32; 4] = [0.093_543_1, -0.049_432_3, 0.025_249_7, -0.012_096_8];

const TP_P875_0: [f32; 4] = [-0.011_500_5, 0.013_662_7, -0.024_120_6, 0.040_148_8];
const TP_P875_1: [f32; 4] = [-0.068_549_3, 0.149_146_2, 0.967_119_8, -0.090_324_6];
const TP_P875_2: [f32; 4] = [0.035_952_8, -0.015_891_5, 0.006_322_7, -0.001_966_5];

/// ITU-R BS.1770-4 Annex 2 `2×` half-sample (`t = +0.5`) symmetric 12-tap Kaiser-windowed sinc
/// (`beta = 2.2`, exact DC sum `1.0000000`, `1.1422×` Gibbs step capture) used for
/// `88.2 kHz <= sr < 176.4 kHz` (`>= 176.4 kHz` internal true-peak evaluation rate).
const TP_2X_P50_0: [f32; 4] = [-0.022_353_6, 0.039_392_1, -0.065_352_1, 0.109_003_2];
const TP_2X_P50_1: [f32; 4] = [-0.202_898_4, 0.642_208_8, 0.642_208_8, -0.202_898_4];
const TP_2X_P50_2: [f32; 4] = [0.109_003_2, -0.065_352_1, 0.039_392_1, -0.022_353_6];

/// Parabolic 3-point extremum refinement on 3 consecutive oversampled points `(a, b, c)`.
/// Captures worst-case inter-tap true peaks without ever boosting flat DC or monotonic ramps.
#[inline(always)]
fn parabolic_extremum_abs(a: f32, b: f32, c: f32) -> f32 {
    let d1 = b - a;
    let d2 = b - c;
    let curv = a - 2.0 * b + c;
    if d1 * d2 >= 0.0 && b * curv < 0.0 {
        let diff = c - a;
        if diff.abs() <= 2.0 * curv.abs() {
            let vertex = b - (diff * diff) / (8.0 * curv);
            return vertex.abs().max(b.abs());
        }
    }
    b.abs()
}

/// Evaluates `2×` half-sample polyphase true peak (`88.2..176.4 kHz`, 1 SIMD phase = 4× fewer MACs)
/// with 2-phase parabolic inter-tap refinement across `(prev_p50, s0, p50)` and `(s0, p50, s1)`.
#[inline(always)]
fn estimate_true_peak_2x_simd(
    hist_mirrored: &[f32; TP_HIST_RING * 2],
    start: usize,
    prev_p50: &mut f32,
) -> f32 {
    let v0 = F32x4::new(
        hist_mirrored[start],
        hist_mirrored[start + 1],
        hist_mirrored[start + 2],
        hist_mirrored[start + 3],
    );
    let v1 = F32x4::new(
        hist_mirrored[start + 4],
        hist_mirrored[start + 5],
        hist_mirrored[start + 6],
        hist_mirrored[start + 7],
    );
    let v2 = F32x4::new(
        hist_mirrored[start + 8],
        hist_mirrored[start + 9],
        hist_mirrored[start + 10],
        hist_mirrored[start + 11],
    );

    let p50 = v0
        .mul(F32x4::load_array(&TP_2X_P50_0))
        .add(v1.mul(F32x4::load_array(&TP_2X_P50_1)))
        .add(v2.mul(F32x4::load_array(&TP_2X_P50_2)))
        .horizontal_sum();

    let s0 = hist_mirrored[start + 5];
    let s1 = hist_mirrored[start + 6];
    let s_new = hist_mirrored[start + 11].abs();
    let pm1 = *prev_p50;
    *prev_p50 = p50;

    s0.abs()
        .max(s1.abs())
        .max(s_new)
        .max(parabolic_extremum_abs(pm1, s0, p50))
        .max(parabolic_extremum_abs(s0, p50, s1))
}

/// Evaluates `1×` BS.1770-4 Annex 2 true peak (`>= 176.4 kHz`, already `>= 192 kHz` native!)
/// using zero FIR convolutions and 3-point parabolic extremum refinement (`0.000 dB` DC/ramp error,
/// `1.13×` excess-curvature Gibbs margin holding `<= -0.30 dBTP` even on `+100 dBFS` brickwall steps).
#[inline(always)]
fn estimate_true_peak_1x(hist_mirrored: &[f32; TP_HIST_RING * 2], start: usize) -> f32 {
    let x_m2 = hist_mirrored[start + 9];
    let x_m1 = hist_mirrored[start + 10];
    let x_0 = hist_mirrored[start + 11];
    let b_abs = x_m1.abs();
    let para = parabolic_extremum_abs(x_m2, x_m1, x_0);
    let tp_est = b_abs + 1.13 * (para - b_abs);
    x_0.abs().max(tp_est)
}

/// Evaluates 4× polyphase true peak with 4-phase parabolic inter-tap refinement on 12 contiguous
/// oldest->newest samples `hist[start..start+12]` using `F32x4` SIMD FMAs.
#[inline(always)]
fn estimate_true_peak_4x_simd(
    hist_mirrored: &[f32; TP_HIST_RING * 2],
    start: usize,
    prev_p625: &mut f32,
    prev_p875: &mut f32,
) -> f32 {
    let v0 = F32x4::new(
        hist_mirrored[start],
        hist_mirrored[start + 1],
        hist_mirrored[start + 2],
        hist_mirrored[start + 3],
    );
    let v1 = F32x4::new(
        hist_mirrored[start + 4],
        hist_mirrored[start + 5],
        hist_mirrored[start + 6],
        hist_mirrored[start + 7],
    );
    let v2 = F32x4::new(
        hist_mirrored[start + 8],
        hist_mirrored[start + 9],
        hist_mirrored[start + 10],
        hist_mirrored[start + 11],
    );

    let p125 = v0
        .mul(F32x4::load_array(&TP_P125_0))
        .add(v1.mul(F32x4::load_array(&TP_P125_1)))
        .add(v2.mul(F32x4::load_array(&TP_P125_2)))
        .horizontal_sum();
    let p375 = v0
        .mul(F32x4::load_array(&TP_P375_0))
        .add(v1.mul(F32x4::load_array(&TP_P375_1)))
        .add(v2.mul(F32x4::load_array(&TP_P375_2)))
        .horizontal_sum();
    let p625 = v0
        .mul(F32x4::load_array(&TP_P625_0))
        .add(v1.mul(F32x4::load_array(&TP_P625_1)))
        .add(v2.mul(F32x4::load_array(&TP_P625_2)))
        .horizontal_sum();
    let p875 = v0
        .mul(F32x4::load_array(&TP_P875_0))
        .add(v1.mul(F32x4::load_array(&TP_P875_1)))
        .add(v2.mul(F32x4::load_array(&TP_P875_2)))
        .horizontal_sum();

    let s0 = hist_mirrored[start + 5].abs();
    let s1 = hist_mirrored[start + 6].abs();
    let s_new = hist_mirrored[start + 11].abs();
    let p_m2 = *prev_p625;
    let p_m1 = *prev_p875;
    *prev_p625 = p625;
    *prev_p875 = p875;

    s0.max(s1)
        .max(s_new)
        .max(parabolic_extremum_abs(p_m2, p_m1, p125))
        .max(parabolic_extremum_abs(p_m1, p125, p375))
        .max(parabolic_extremum_abs(p125, p375, p625))
        .max(parabolic_extremum_abs(p375, p625, p875))
}

/// `1.50 ms` (`72` @ 48 kHz, `144` @ 96 kHz, `288` @ 192 kHz) Lookahead ITU-R BS.1770-4 Annex 2
/// Adaptive (`4×` / `2×` / `1×`) True-Peak Soft-Knee Brickwall Limiter using an **$O(1)$ Two-Block
/// (van Herk / Gil-Werman) Sliding-Window Maximum** spanning `[w - delay ..= w]`.
#[repr(C, align(64))]
pub struct LookaheadBrickwallLimiter {
    delay_l: [f32; MAX_LOOKAHEAD_SAMPLES],
    delay_r: [f32; MAX_LOOKAHEAD_SAMPLES],
    peak_ring: [f32; MAX_LOOKAHEAD_SAMPLES],
    prefix_max: [f32; MAX_LOOKAHEAD_SAMPLES],
    hist_l: [f32; TP_HIST_RING * 2],
    hist_r: [f32; TP_HIST_RING * 2],
    prev_p625_l: f32,
    prev_p875_l: f32,
    prev_p625_r: f32,
    prev_p875_r: f32,
    hist_write_idx: usize,
    delay_len: usize,
    window_len: usize, // `delay_len + 1`, so `read_idx = w - delay_len` is strictly inside the window!
    write_idx: usize,
    block_pos: usize,
    curr_block_max: f32,
    gain_smooth: f32,
    slow_env: f32,
    inv_lookahead: f32,
    attack_floor: f32,
    fast_rel_coeff: f32,
    slow_rel_coeff: f32,
    oversample_factor: u8,
    last_gr_q16: u32,
}

impl LookaheadBrickwallLimiter {
    /// Strictly all-zero `.bss` constructor (call `init(sr)` before processing).
    pub const fn zeroed() -> Self {
        Self {
            delay_l: [0.0; MAX_LOOKAHEAD_SAMPLES],
            delay_r: [0.0; MAX_LOOKAHEAD_SAMPLES],
            peak_ring: [0.0; MAX_LOOKAHEAD_SAMPLES],
            prefix_max: [0.0; MAX_LOOKAHEAD_SAMPLES],
            hist_l: [0.0; TP_HIST_RING * 2],
            hist_r: [0.0; TP_HIST_RING * 2],
            prev_p625_l: 0.0,
            prev_p875_l: 0.0,
            prev_p625_r: 0.0,
            prev_p875_r: 0.0,
            hist_write_idx: 0,
            delay_len: 0,
            window_len: 0,
            write_idx: 0,
            block_pos: 0,
            curr_block_max: 0.0,
            gain_smooth: 0.0,
            slow_env: 0.0,
            inv_lookahead: 0.0,
            attack_floor: 0.0,
            fast_rel_coeff: 0.0,
            slow_rel_coeff: 0.0,
            oversample_factor: 0,
            last_gr_q16: 0,
        }
    }

    /// Returns peak lookahead gain reduction from the last quantum in Q16.16 dB.
    #[inline]
    pub const fn limiter_gr_q16(&self) -> u32 {
        self.last_gr_q16
    }

    /// Returns the BS.1770-4 Annex 2 adaptive oversampling factor (`4`, `2`, or `1`).
    #[inline]
    pub const fn oversample_factor(&self) -> u8 {
        self.oversample_factor
    }

    pub fn init(&mut self, sample_rate_hz: f32) {
        let sr = clamp_f32(sample_rate_hz, 8_000.0, 192_000.0);
        // BS.1770-4 Annex 2 adaptive oversampling targeting >= 192 kHz internal true-peak rate:
        // 4x for < 88.2 kHz (8..48k), 2x for 88.2..176.4 kHz (96k), 1x for >= 176.4 kHz (192k).
        self.oversample_factor = if sr < 88_200.0 {
            4
        } else if sr < 176_400.0 {
            2
        } else {
            1
        };
        // Exact 1.50 ms lookahead delay (`12` @ 8 kHz, `72` @ 48 kHz, `144` @ 96 kHz, `288` @ 192 kHz)
        let delay = (((0.0015 * sr) + 0.5) as usize).clamp(12, 384);
        self.delay_len = delay;
        // Sliding max covers `[w - delay ..= w]` (`delay + 1` samples), strictly including `read_idx`!
        self.window_len = delay + 1;
        // Account for polyphase FIR group delay (6 samples for 4x/2x, 2 samples for 1x parabolic)
        let fir_gd = if self.oversample_factor >= 2 { 6 } else { 2 };
        let eff_lookahead = delay.saturating_sub(fir_gd).max(6);
        self.inv_lookahead = 1.0 / (eff_lookahead as f32);
        // Sample-rate-scaled minimum attack floor (avoids collapsing 1.5 ms lookahead ramp at 192 kHz)
        self.attack_floor = clamp_f32(0.002 * (48_000.0 / sr), 0.000_2, 0.015);
        self.delay_l.fill(0.0);
        self.delay_r.fill(0.0);
        self.peak_ring.fill(0.0);
        self.prefix_max.fill(0.0);
        self.hist_l.fill(0.0);
        self.hist_r.fill(0.0);
        self.prev_p625_l = 0.0;
        self.prev_p875_l = 0.0;
        self.prev_p625_r = 0.0;
        self.prev_p875_r = 0.0;
        self.hist_write_idx = 0;
        self.write_idx = 0;
        self.block_pos = 0;
        self.curr_block_max = 0.0;
        self.last_gr_q16 = 0;
        self.gain_smooth = 1.0;
        self.slow_env = 1.0;
        // Dual-stage program-dependent release (`40 ms` transient / `250 ms` sustained)
        self.fast_rel_coeff = fast_exp(-1.0 / (0.040 * sr));
        self.slow_rel_coeff = fast_exp(-1.0 / (0.250 * sr));
    }

    /// $C^1$ soft-knee + brickwall gain law mapping peak amplitude `p` to required target gain `<= 1.0`
    /// such that `p * gain <= LIMITER_CEILING_LINEAR` (`-0.30 dBFS`) everywhere and `gain <= 1.0` strictly.
    #[inline(always)]
    fn compute_target_gain(peak: f32) -> f32 {
        if peak <= LIMITER_KNEE_START_LINEAR {
            return 1.0;
        }
        let brickwall = LIMITER_CEILING_LINEAR / peak;
        if peak < LIMITER_KNEE_END_LINEAR {
            let t = (peak - LIMITER_KNEE_START_LINEAR) * LIMITER_INV_KNEE_WIDTH;
            let knee_out = LIMITER_KNEE_START_LINEAR
                + (LIMITER_CEILING_LINEAR - LIMITER_KNEE_START_LINEAR) * t * (2.0 - t);
            let soft_g = (knee_out / peak).min(1.0);
            if soft_g < brickwall {
                soft_g
            } else {
                brickwall
            }
        } else {
            brickwall.min(1.0)
        }
    }

    /// Processes 128 stereo frames into `out_l` / `out_r`, returning `(peak_l, peak_r)`.
    pub fn process_quantum_128(
        &mut self,
        in_l: &[f32; AUDIO_QUANTUM_FRAMES],
        in_r: &[f32; AUDIO_QUANTUM_FRAMES],
        out_l: &mut [f32; AUDIO_QUANTUM_FRAMES],
        out_r: &mut [f32; AUDIO_QUANTUM_FRAMES],
    ) -> (f32, f32) {
        if self.delay_len == 0 {
            out_l.fill(0.0);
            out_r.fill(0.0);
            self.last_gr_q16 = 0;
            return (0.0, 0.0);
        }

        let delay = self.delay_len;
        let win = self.window_len;
        let mut max_out_l = 0.0f32;
        let mut max_out_r = 0.0f32;
        let mut min_eff_g = 1.0f32;

        for n in 0..AUDIO_QUANTUM_FRAMES {
            let xl = sanitize_scalar(in_l[n]);
            let xr = sanitize_scalar(in_r[n]);

            // Write into mirrored 16-sample history ring so `[h + 5 .. h + 17]` is contiguous oldest->newest
            let hw = self.hist_write_idx;
            self.hist_l[hw] = xl;
            self.hist_l[hw + TP_HIST_RING] = xl;
            self.hist_r[hw] = xr;
            self.hist_r[hw + TP_HIST_RING] = xr;
            let hist_start = hw + 5;
            self.hist_write_idx = (hw + 1) & TP_HIST_MASK;

            let inst_peak = match self.oversample_factor {
                4 => estimate_true_peak_4x_simd(
                    &self.hist_l,
                    hist_start,
                    &mut self.prev_p625_l,
                    &mut self.prev_p875_l,
                )
                .max(estimate_true_peak_4x_simd(
                    &self.hist_r,
                    hist_start,
                    &mut self.prev_p625_r,
                    &mut self.prev_p875_r,
                )),
                2 => {
                    estimate_true_peak_2x_simd(&self.hist_l, hist_start, &mut self.prev_p875_l).max(
                        estimate_true_peak_2x_simd(&self.hist_r, hist_start, &mut self.prev_p875_r),
                    )
                }
                _ => estimate_true_peak_1x(&self.hist_l, hist_start)
                    .max(estimate_true_peak_1x(&self.hist_r, hist_start)),
            };

            let w = self.write_idx;
            let read_idx = (w.wrapping_sub(delay)) & LOOKAHEAD_BUF_MASK;
            let delayed_l = self.delay_l[read_idx];
            let delayed_r = self.delay_r[read_idx];

            self.delay_l[w] = xl;
            self.delay_r[w] = xr;
            self.peak_ring[w] = inst_peak;

            // O(1) van Herk / Gil-Werman two-block sliding-window maximum over `win = delay + 1`
            // samples `[w - delay ..= w]`, strictly covering `read_idx = w - delay`!
            if self.block_pos == 0 {
                self.curr_block_max = inst_peak;
                let mut acc = 0.0f32;
                let mut k = 0usize;
                while k < win {
                    let idx = (w.wrapping_sub(k)) & LOOKAHEAD_BUF_MASK;
                    let v = self.peak_ring[idx];
                    if v > acc {
                        acc = v;
                    }
                    self.prefix_max[idx] = acc;
                    k += 1;
                }
            } else if inst_peak > self.curr_block_max {
                self.curr_block_max = inst_peak;
            }
            let suffix_at_tail = self.prefix_max[read_idx];
            let window_peak = if self.curr_block_max > suffix_at_tail {
                self.curr_block_max
            } else {
                suffix_at_tail
            };

            self.block_pos += 1;
            if self.block_pos >= win {
                self.block_pos = 0;
            }
            self.write_idx = (w + 1) & LOOKAHEAD_BUF_MASK;

            // Lookahead gain envelope with smooth program-dependent dual-stage release toward `target_g`
            let target_g = Self::compute_target_gain(window_peak);
            if target_g < self.slow_env {
                self.slow_env = target_g + self.slow_rel_coeff * (self.slow_env - target_g);
            } else {
                self.slow_env = target_g - self.slow_rel_coeff * (target_g - self.slow_env);
            }

            if target_g < self.gain_smooth {
                // Linear attack slope bounded by effective lookahead guarantees arrival before peak hits `delayed`
                let max_step = (1.0 - target_g) * self.inv_lookahead + self.attack_floor;
                let next_g = self.gain_smooth - max_step;
                self.gain_smooth = if next_g > target_g { next_g } else { target_g };
            } else {
                let rel = if self.gain_smooth < self.slow_env - 0.08 {
                    self.fast_rel_coeff
                } else {
                    self.slow_rel_coeff
                };
                self.gain_smooth = target_g - rel * (target_g - self.gain_smooth);
            }

            // Safety brickwall clamp on delayed sample itself
            let del_abs = delayed_l.abs().max(delayed_r.abs());
            let mut eff_g = self.gain_smooth;
            if del_abs * eff_g > LIMITER_CEILING_LINEAR {
                eff_g = LIMITER_CEILING_LINEAR / del_abs;
                self.gain_smooth = eff_g;
            }
            if eff_g < min_eff_g {
                min_eff_g = eff_g;
            }

            let yl = clamp_f32(
                delayed_l * eff_g,
                -LIMITER_CEILING_LINEAR,
                LIMITER_CEILING_LINEAR,
            );
            let yr = clamp_f32(
                delayed_r * eff_g,
                -LIMITER_CEILING_LINEAR,
                LIMITER_CEILING_LINEAR,
            );
            out_l[n] = yl;
            out_r[n] = yr;

            let al = yl.abs();
            let ar = yr.abs();
            if al > max_out_l {
                max_out_l = al;
            }
            if ar > max_out_r {
                max_out_r = ar;
            }
        }

        self.prev_p625_l = sanitize_scalar(self.prev_p625_l);
        self.prev_p875_l = sanitize_scalar(self.prev_p875_l);
        self.prev_p625_r = sanitize_scalar(self.prev_p625_r);
        self.prev_p875_r = sanitize_scalar(self.prev_p875_r);
        self.gain_smooth = sanitize_scalar(self.gain_smooth).clamp(1.0e-6, 1.0);
        self.slow_env = sanitize_scalar(self.slow_env).clamp(1.0e-6, 1.0);
        self.last_gr_q16 = if min_eff_g >= 0.999_999 {
            0
        } else {
            let gr_db = clamp_f32(-6.020_6 * fast_log2(min_eff_g), 0.0, 120.0);
            (gr_db * 65_536.0 + 0.5) as u32
        };
        (max_out_l, max_out_r)
    }
}
