//! 8-Line Householder Stereo FDN Reverb (Jot Per-Line RT60, Sample-Rate-Invariant Damping,
//! Pairwise-Prime Delays & 20 Hz DC Blocker), 5-Bus Priority Mixer with Broadband Ducking +
//! `2.4 kHz` Spectral Carving, and `1.5 ms` $O(1)$ Sliding-Max 4× True-Peak Soft-Knee Brickwall Limiter.

use crate::math::{clamp_f32, db_to_linear, fast_exp, fast_exp2, next_prime};
use crate::simd::{sanitize_scalar, F32x4};
use crate::svf::StereoBellSvf;
use crate::AUDIO_QUANTUM_FRAMES;
use core::f32::consts::TAU;

pub const NUM_MIX_BUSES: usize = 5;

/// Co-prime base delay lengths in samples @ 48 kHz (`23.27 ms .. 69.35 ms`), scaled to runtime `sample_rate`
/// and snapped to strictly distinct primes via `next_prime()`.
const FDN_BASE_DELAYS_48K: [usize; 8] = [1117, 1361, 1607, 1931, 2237, 2591, 2953, 3329];
const FDN_LINE_LEN: usize = 8192; // Power of two >= 3329 * (96000 / 48000) = 6658
const FDN_LINE_MASK: usize = FDN_LINE_LEN - 1;

/// Target low-frequency reverberation time (`RT60 = 1.45 s`) and HF air-absorption pole (`6.5 kHz`).
const FDN_TARGET_RT60_S: f32 = 1.45;
const FDN_DAMP_CUTOFF_HZ: f32 = 6_500.0;
const FDN_DC_BLOCK_HZ: f32 = 30.0;

/// `3 * log2(10) = 9.9657843` so `g_i = 10^(-3 * M_i / (RT60 * fs)) = 2^(-9.9657843 * M_i / (RT60 * fs))`.
const THREE_LOG2_10: f32 = 9.965_784;

/// 8-Delay-Line Stereo Feedback Delay Network using an $O(N)$ Orthogonal Householder Matrix
/// (`H_8 = I - (2/8) * 1 * 1^T`), Jot per-line RT60 gains, sample-rate-invariant HF damping,
/// orthogonal stereo output taps (Hamasaki decorrelation), and a 20 Hz output DC blocker.
#[repr(C, align(64))]
pub struct HouseholderFdnReverb8 {
    lines: [[f32; FDN_LINE_LEN]; 8],
    delays: [usize; 8],
    feedback_a: [f32; 4],
    feedback_b: [f32; 4],
    lp_state_a: [f32; 4],
    lp_state_b: [f32; 4],
    write_pos: usize,
    damp_coeff: f32,
    dc_r: f32,
    dc_in_x: f32,
    dc_in_y: f32,
    dc_x_l: f32,
    dc_y_l: f32,
    dc_x_r: f32,
    dc_y_r: f32,
    er_tap_l: usize,
    er_tap_r: usize,
}

impl HouseholderFdnReverb8 {
    /// Strictly all-zero `.bss` constructor (call `init(sr)` before processing).
    pub const fn zeroed() -> Self {
        Self {
            lines: [[0.0; FDN_LINE_LEN]; 8],
            delays: [0; 8],
            feedback_a: [0.0; 4],
            feedback_b: [0.0; 4],
            lp_state_a: [0.0; 4],
            lp_state_b: [0.0; 4],
            write_pos: 0,
            damp_coeff: 0.0,
            dc_r: 0.0,
            dc_in_x: 0.0,
            dc_in_y: 0.0,
            dc_x_l: 0.0,
            dc_y_l: 0.0,
            dc_x_r: 0.0,
            dc_y_r: 0.0,
            er_tap_l: 0,
            er_tap_r: 0,
        }
    }

    pub fn init(&mut self, sample_rate_hz: f32) {
        let sr = clamp_f32(sample_rate_hz, 22_050.0, 96_000.0);
        let scale = sr / 48_000.0;

        let mut prev_prime = 127usize;
        for (i, &base_d) in FDN_BASE_DELAYS_48K.iter().enumerate() {
            let scaled = (((base_d as f32) * scale) as usize).max(prev_prime + 2);
            let p = next_prime(scaled).min(FDN_LINE_LEN - 64);
            self.delays[i] = p;
            prev_prime = p;
            self.lines[i].fill(0.0);
        }

        // Jot per-line RT60 feedback gains (`g_i = 10^(-3 * M_i / (RT60 * fs))`) -> uniform modal decay!
        let inv_rt60_sr = 1.0 / (FDN_TARGET_RT60_S * sr);
        for i in 0..4 {
            self.feedback_a[i] = clamp_f32(
                fast_exp2(-THREE_LOG2_10 * (self.delays[i] as f32) * inv_rt60_sr),
                0.1,
                0.96,
            );
            self.feedback_b[i] = clamp_f32(
                fast_exp2(-THREE_LOG2_10 * (self.delays[i + 4] as f32) * inv_rt60_sr),
                0.1,
                0.96,
            );
        }

        // Sample-rate-invariant 1-pole HF absorption & 20 Hz DC blocker pole
        self.damp_coeff = clamp_f32(fast_exp(-TAU * FDN_DAMP_CUTOFF_HZ / sr), 0.05, 0.92);
        self.dc_r = clamp_f32(fast_exp(-TAU * FDN_DC_BLOCK_HZ / sr), 0.90, 0.9995);

        self.lp_state_a = [0.0; 4];
        self.lp_state_b = [0.0; 4];
        self.dc_in_x = 0.0;
        self.dc_in_y = 0.0;
        self.dc_x_l = 0.0;
        self.dc_y_l = 0.0;
        self.dc_x_r = 0.0;
        self.dc_y_r = 0.0;
        self.write_pos = 0;

        self.er_tap_l = ((528.0 * scale) as usize).clamp(64, FDN_LINE_LEN - 16);
        self.er_tap_r = ((816.0 * scale) as usize).clamp(96, FDN_LINE_LEN - 16);
    }

    /// Returns the runtime-computed delay lengths (for verification / diagnostics).
    #[inline]
    pub fn delay_lengths(&self) -> [usize; 8] {
        self.delays
    }

    /// Processes the 128-sample auxiliary reverb send buffer in 8 sub-quanta of 16 samples,
    /// flushing subnormal/non-finite states every 16 samples and writing DC-blocked decorrelated
    /// stereo wet audio into `wet_l` / `wet_r`.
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

        let fb_a = F32x4::load_array(&self.feedback_a);
        let fb_b = F32x4::load_array(&self.feedback_b);
        let damp = F32x4::splat(self.damp_coeff);
        let one_minus_damp = F32x4::splat(1.0 - self.damp_coeff);
        let in_scale = F32x4::splat(0.22);
        let dc_r = self.dc_r;

        let mut lp_a = F32x4::load_array(&self.lp_state_a);
        let mut lp_b = F32x4::load_array(&self.lp_state_b);
        let mut dc_in_x = self.dc_in_x;
        let mut dc_in_y = self.dc_in_y;
        let mut dc_x_l = self.dc_x_l;
        let mut dc_y_l = self.dc_y_l;
        let mut dc_x_r = self.dc_x_r;
        let mut dc_y_r = self.dc_y_r;

        // Orthogonal sign vectors for Hamasaki decorrelated stereo extraction (`dot(signs_l, signs_r) == 0`)
        let signs_la = F32x4::new(0.35, -0.35, 0.35, -0.35);
        let signs_lb = F32x4::new(0.35, -0.35, 0.35, -0.35);
        let signs_ra = F32x4::new(0.35, 0.35, -0.35, -0.35);
        let signs_rb = F32x4::new(-0.35, -0.35, 0.35, 0.35);

        for sub in 0..8 {
            let base_n = sub * 16;
            for s in 0..16 {
                let n = base_n + s;
                let w = self.write_pos;
                let raw_in = sanitize_scalar(send_in[n]);
                // Input DC blocker prevents DC offsets from exciting the Householder λ=-1 infrasonic mode
                let x_in = raw_in - dc_in_x + dc_r * dc_in_y;
                dc_in_x = raw_in;
                dc_in_y = x_in;

                let y_a = F32x4::new(
                    self.lines[0][(w.wrapping_sub(self.delays[0])) & FDN_LINE_MASK],
                    self.lines[1][(w.wrapping_sub(self.delays[1])) & FDN_LINE_MASK],
                    self.lines[2][(w.wrapping_sub(self.delays[2])) & FDN_LINE_MASK],
                    self.lines[3][(w.wrapping_sub(self.delays[3])) & FDN_LINE_MASK],
                );
                let y_b = F32x4::new(
                    self.lines[4][(w.wrapping_sub(self.delays[4])) & FDN_LINE_MASK],
                    self.lines[5][(w.wrapping_sub(self.delays[5])) & FDN_LINE_MASK],
                    self.lines[6][(w.wrapping_sub(self.delays[6])) & FDN_LINE_MASK],
                    self.lines[7][(w.wrapping_sub(self.delays[7])) & FDN_LINE_MASK],
                );

                // Sample-rate-invariant 1-pole HF room absorption per delay line
                lp_a = y_a.mul(one_minus_damp).add(lp_a.mul(damp));
                lp_b = y_b.mul(one_minus_damp).add(lp_b.mul(damp));

                // 8x8 Orthogonal Householder reflection: `H_8 * v = v - (2/8) * sum(v)`
                let two_over_n_sum = (lp_a.horizontal_sum() + lp_b.horizontal_sum()) * 0.25;
                let reflect = F32x4::splat(two_over_n_sum);
                let inj = F32x4::splat(x_in).mul(in_scale);

                // Per-line Jot RT60 feedback scaling; subnormals flushed at 16-sample boundary below.
                let next_a = lp_a.sub(reflect).mul(fb_a).add(inj);
                let next_b = lp_b.sub(reflect).mul(fb_b).add(inj);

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

                // Early reflections (Haas precedence zone 11ms / 17ms) + Late diffuse FDN tail
                let er_l = self.lines[0][(w.wrapping_sub(self.er_tap_l)) & FDN_LINE_MASK] * 0.25;
                let er_r = self.lines[1][(w.wrapping_sub(self.er_tap_r)) & FDN_LINE_MASK] * 0.25;

                let raw_l = er_l + y_a.mul(signs_la).add(y_b.mul(signs_lb)).horizontal_sum();
                let raw_r = er_r + y_a.mul(signs_ra).add(y_b.mul(signs_rb)).horizontal_sum();

                // 1st-order 20 Hz DC blocker: `y[n] = x[n] - x[n-1] + r * y[n-1]`
                let blk_l = raw_l - dc_x_l + dc_r * dc_y_l;
                dc_x_l = raw_l;
                dc_y_l = blk_l;

                let blk_r = raw_r - dc_x_r + dc_r * dc_y_r;
                dc_x_r = raw_r;
                dc_y_r = blk_r;

                wet_l[n] = blk_l;
                wet_r[n] = blk_r;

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
    }
}

/// 5-Bus Priority Mixer (`P0 Dialogue > P1 Critical > P2 Combat > P3 Music > P4 Ambience`)
/// with Broadband Ducking (`P0+P1 -> P3, P4`) and Dynamic `2.4 kHz` Spectral Carving (`P0 -> P2`).
#[repr(C, align(64))]
pub struct PriorityBusMixer5 {
    pub bus_l: [[f32; AUDIO_QUANTUM_FRAMES]; NUM_MIX_BUSES],
    pub bus_r: [[f32; AUDIO_QUANTUM_FRAMES]; NUM_MIX_BUSES],
    pub reverb_send: [f32; AUDIO_QUANTUM_FRAMES],
    pub bus_gain_curr: [f32; NUM_MIX_BUSES],
    pub bus_gain_target: [f32; NUM_MIX_BUSES],
    duck_env_broadband: f32,
    duck_env_dialogue: f32,
    broad_attack_coeff: f32,
    broad_release_coeff: f32,
    vo_attack_coeff: f32,
    vo_release_coeff: f32,
    inv_sample_rate: f32,
    combat_notch_svf: StereoBellSvf,
}

impl PriorityBusMixer5 {
    /// Strictly all-zero `.bss` constructor (call `init(sr)` before processing).
    pub const fn zeroed() -> Self {
        Self {
            bus_l: [[0.0; AUDIO_QUANTUM_FRAMES]; NUM_MIX_BUSES],
            bus_r: [[0.0; AUDIO_QUANTUM_FRAMES]; NUM_MIX_BUSES],
            reverb_send: [0.0; AUDIO_QUANTUM_FRAMES],
            bus_gain_curr: [0.0; NUM_MIX_BUSES],
            bus_gain_target: [0.0; NUM_MIX_BUSES],
            duck_env_broadband: 0.0,
            duck_env_dialogue: 0.0,
            broad_attack_coeff: 0.0,
            broad_release_coeff: 0.0,
            vo_attack_coeff: 0.0,
            vo_release_coeff: 0.0,
            inv_sample_rate: 0.0,
            combat_notch_svf: StereoBellSvf::new(),
        }
    }

    pub fn init(&mut self, sample_rate_hz: f32) {
        let sr = clamp_f32(sample_rate_hz, 22_050.0, 96_000.0);
        self.inv_sample_rate = 1.0 / sr;
        self.bus_gain_curr = [1.0; NUM_MIX_BUSES];
        self.bus_gain_target = [1.0; NUM_MIX_BUSES];
        self.duck_env_broadband = 0.0;
        self.duck_env_dialogue = 0.0;
        // Broadband ducking: Attack = 50 ms, Release = 800 ms
        self.broad_attack_coeff = 1.0 - fast_exp(-1.0 / (0.050 * sr));
        self.broad_release_coeff = 1.0 - fast_exp(-1.0 / (0.800 * sr));
        // Spectral carving (`P0 Dialogue -> P2 Combat`): Attack = 15 ms, Release = 250 ms
        self.vo_attack_coeff = 1.0 - fast_exp(-1.0 / (0.015 * sr));
        self.vo_release_coeff = 1.0 - fast_exp(-1.0 / (0.250 * sr));
        self.combat_notch_svf = StereoBellSvf::new();
        self.combat_notch_svf
            .set_bell(2400.0, 1.2, 0.0, self.inv_sample_rate);
        self.clear_buffers();
    }

    #[inline]
    pub fn clear_buffers(&mut self) {
        for b in 0..NUM_MIX_BUSES {
            self.bus_l[b].fill(0.0);
            self.bus_r[b].fill(0.0);
        }
        self.reverb_send.fill(0.0);
    }

    #[inline]
    pub fn set_bus_gain(&mut self, bus_id: u8, gain_linear: f32) {
        let idx = bus_id as usize;
        if idx < NUM_MIX_BUSES && gain_linear.is_finite() {
            self.bus_gain_target[idx] = clamp_f32(gain_linear, 0.0, 2.0);
        } else if bus_id == 5 && gain_linear.is_finite() {
            let g = clamp_f32(gain_linear, 0.0, 2.0);
            self.bus_gain_target.fill(g);
        }
    }

    /// Mixes all 5 priority buses + stereo FDN reverb into `mix_l` / `mix_r` with sample-accurate
    /// fader smoothing, `-7.5 dB` Music/Ambience ducking, and `-4.5 dB @ 2.4 kHz` Combat spectral carving.
    pub fn mix_down_quantum(
        &mut self,
        reverb_wet_l: &[f32; AUDIO_QUANTUM_FRAMES],
        reverb_wet_r: &[f32; AUDIO_QUANTUM_FRAMES],
        mix_l: &mut [f32; AUDIO_QUANTUM_FRAMES],
        mix_r: &mut [f32; AUDIO_QUANTUM_FRAMES],
    ) {
        let inv_n = 1.0 / (AUDIO_QUANTUM_FRAMES as f32);
        let mut dg = [0.0f32; NUM_MIX_BUSES];
        for (b, slot) in dg.iter_mut().enumerate() {
            *slot = (self.bus_gain_target[b] - self.bus_gain_curr[b]) * inv_n;
        }

        let mut g0 = self.bus_gain_curr[0]; // P0 Dialogue
        let mut g1 = self.bus_gain_curr[1]; // P1 Critical
        let mut g2 = self.bus_gain_curr[2]; // P2 Combat
        let mut g3 = self.bus_gain_curr[3]; // P3 Music
        let mut g4 = self.bus_gain_curr[4]; // P4 Ambience

        for sub in 0..8 {
            // Update Combat 2.4 kHz spectral-carving bell notch every 16 samples from Dialogue envelope
            let vo_drive = clamp_f32(self.duck_env_dialogue * 4.0, 0.0, 1.0);
            let notch_db = -4.5 * vo_drive;
            self.combat_notch_svf
                .set_bell(2400.0, 1.2, notch_db, self.inv_sample_rate);

            let base_n = sub * 16;
            for s in 0..16 {
                let n = base_n + s;
                g0 += dg[0];
                g1 += dg[1];
                g2 += dg[2];
                g3 += dg[3];
                g4 += dg[4];

                let p0_l = self.bus_l[0][n] * g0;
                let p0_r = self.bus_r[0][n] * g0;
                let p1_l = self.bus_l[1][n] * g1;
                let p1_r = self.bus_r[1][n] * g1;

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

                // Ducking factor: up to -7.5 dB (0.4217 linear) on Music (P3) and Ambience (P4)
                let duck_amt = clamp_f32(self.duck_env_broadband * 3.0, 0.0, 1.0);
                let duck_gain = db_to_linear(-7.5 * duck_amt);

                // Apply dynamic 2.4 kHz vocal-presence notch to P2 Combat bus
                let raw_c_l = self.bus_l[2][n] * g2;
                let raw_c_r = self.bus_r[2][n] * g2;
                let (p2_l, p2_r) = self
                    .combat_notch_svf
                    .process_stereo_sample(raw_c_l, raw_c_r);

                let p3_l = self.bus_l[3][n] * g3 * duck_gain;
                let p3_r = self.bus_r[3][n] * g3 * duck_gain;
                let p4_l = self.bus_l[4][n] * g4 * duck_gain;
                let p4_r = self.bus_r[4][n] * g4 * duck_gain;

                mix_l[n] = p0_l + p1_l + p2_l + p3_l + p4_l + reverb_wet_l[n];
                mix_r[n] = p0_r + p1_r + p2_r + p3_r + p4_r + reverb_wet_r[n];
            }
            self.combat_notch_svf.sanitize_states();
        }

        self.duck_env_dialogue = sanitize_scalar(self.duck_env_dialogue);
        self.duck_env_broadband = sanitize_scalar(self.duck_env_broadband);
        self.bus_gain_curr = self.bus_gain_target;
    }
}

const MAX_LOOKAHEAD_SAMPLES: usize = 256;
const LOOKAHEAD_BUF_MASK: usize = MAX_LOOKAHEAD_SAMPLES - 1;

/// True Ceiling = `-0.30 dBFS` (`10^(-0.30 / 20) = 0.966050879`), preventing DAC/Opus inter-sample overs.
pub const LIMITER_CEILING_LINEAR: f32 = 0.966_050_88;
const LIMITER_KNEE_START_LINEAR: f32 = 0.707_945_78; // -3.0 dBFS soft-knee onset
/// Exact $C^1$ quadratic knee endpoint: `knee_start + 2 * (ceiling - knee_start) = 1.22415598`,
/// guaranteeing slope `1.0` at `knee_start`, slope `0.0` at `knee_end`, and `soft_g <= 1.0` everywhere!
const LIMITER_KNEE_END_LINEAR: f32 =
    LIMITER_KNEE_START_LINEAR + 2.0 * (LIMITER_CEILING_LINEAR - LIMITER_KNEE_START_LINEAR);
const LIMITER_INV_KNEE_WIDTH: f32 = 1.0 / (LIMITER_KNEE_END_LINEAR - LIMITER_KNEE_START_LINEAR);

/// 4× true-peak oversampling estimator on 4 consecutive samples `(x0, x1, x2, x3)`.
/// Combines sample peaks with unity-DC half-sample sinc (`[-0.11, 0.61, 0.61, -0.11]`, catching `fs/4`
/// inter-sample overs at `1.44x >= sqrt(2)`) and cubic Hermite quarter-sample taps (`t = 0.25, 0.75`).
#[inline(always)]
fn estimate_true_peak_4x(h: &[f32; 4]) -> f32 {
    let x0 = h[0];
    let x1 = h[1];
    let x2 = h[2];
    let x3 = h[3];
    let p50 = -0.11 * (x0 + x3) + 0.61 * (x1 + x2);
    let p25 = -0.070_312_5 * x0 + 0.867_187_5 * x1 + 0.226_562_5 * x2 - 0.023_437_5 * x3;
    let p75 = -0.023_437_5 * x0 + 0.226_562_5 * x1 + 0.867_187_5 * x2 - 0.070_312_5 * x3;
    x3.abs()
        .max(x2.abs())
        .max(p50.abs())
        .max(p25.abs())
        .max(p75.abs())
}

/// `1.50 ms` (`72 samples` @ 48 kHz) Lookahead 4× True-Peak Soft-Knee Brickwall Limiter using an
/// **$O(1)$ Two-Block (van Herk / Gil-Werman) Sliding-Window Maximum** spanning `[w - delay ..= w]`.
#[repr(C, align(64))]
pub struct LookaheadBrickwallLimiter {
    delay_l: [f32; MAX_LOOKAHEAD_SAMPLES],
    delay_r: [f32; MAX_LOOKAHEAD_SAMPLES],
    peak_ring: [f32; MAX_LOOKAHEAD_SAMPLES],
    prefix_max: [f32; MAX_LOOKAHEAD_SAMPLES],
    hist_l: [f32; 4],
    hist_r: [f32; 4],
    delay_len: usize,
    window_len: usize, // `delay_len + 1`, so `read_idx = w - delay_len` is strictly inside the window!
    write_idx: usize,
    block_pos: usize,
    curr_block_max: f32,
    gain_smooth: f32,
    slow_env: f32,
    inv_lookahead: f32,
    fast_rel_coeff: f32,
    slow_rel_coeff: f32,
}

impl LookaheadBrickwallLimiter {
    /// Strictly all-zero `.bss` constructor (call `init(sr)` before processing).
    pub const fn zeroed() -> Self {
        Self {
            delay_l: [0.0; MAX_LOOKAHEAD_SAMPLES],
            delay_r: [0.0; MAX_LOOKAHEAD_SAMPLES],
            peak_ring: [0.0; MAX_LOOKAHEAD_SAMPLES],
            prefix_max: [0.0; MAX_LOOKAHEAD_SAMPLES],
            hist_l: [0.0; 4],
            hist_r: [0.0; 4],
            delay_len: 0,
            window_len: 0,
            write_idx: 0,
            block_pos: 0,
            curr_block_max: 0.0,
            gain_smooth: 0.0,
            slow_env: 0.0,
            inv_lookahead: 0.0,
            fast_rel_coeff: 0.0,
            slow_rel_coeff: 0.0,
        }
    }

    pub fn init(&mut self, sample_rate_hz: f32) {
        let sr = clamp_f32(sample_rate_hz, 22_050.0, 96_000.0);
        // Exact 1.50 ms lookahead delay (`72` samples @ 48 kHz, `144` @ 96 kHz)
        let delay = (((0.0015 * sr) + 0.5) as usize).clamp(16, 192);
        self.delay_len = delay;
        // Sliding max covers `[w - delay ..= w]` (`delay + 1` samples), strictly including `read_idx`!
        self.window_len = delay + 1;
        self.inv_lookahead = 1.0 / (delay as f32);
        self.delay_l.fill(0.0);
        self.delay_r.fill(0.0);
        self.peak_ring.fill(0.0);
        self.prefix_max.fill(0.0);
        self.hist_l = [0.0; 4];
        self.hist_r = [0.0; 4];
        self.write_idx = 0;
        self.block_pos = 0;
        self.curr_block_max = 0.0;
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
            return (0.0, 0.0);
        }

        let delay = self.delay_len;
        let win = self.window_len;
        let mut max_out_l = 0.0f32;
        let mut max_out_r = 0.0f32;

        for n in 0..AUDIO_QUANTUM_FRAMES {
            let xl = sanitize_scalar(in_l[n]);
            let xr = sanitize_scalar(in_r[n]);

            // Shift 4-sample true-peak oversampling history
            self.hist_l[0] = self.hist_l[1];
            self.hist_l[1] = self.hist_l[2];
            self.hist_l[2] = self.hist_l[3];
            self.hist_l[3] = xl;

            self.hist_r[0] = self.hist_r[1];
            self.hist_r[1] = self.hist_r[2];
            self.hist_r[2] = self.hist_r[3];
            self.hist_r[3] = xr;

            let inst_peak =
                estimate_true_peak_4x(&self.hist_l).max(estimate_true_peak_4x(&self.hist_r));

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

            // Lookahead gain envelope with adaptive dual-stage release
            let target_g = Self::compute_target_gain(window_peak);
            if target_g < self.slow_env {
                self.slow_env = target_g + self.slow_rel_coeff * (self.slow_env - target_g);
            } else {
                self.slow_env = 1.0 - self.slow_rel_coeff * (1.0 - self.slow_env);
            }

            if target_g < self.gain_smooth {
                // Linear attack slope bounded by lookahead distance guarantees arrival before peak hits `delayed`
                let max_step = (1.0 - target_g) * self.inv_lookahead + 0.002;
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

        self.gain_smooth = sanitize_scalar(self.gain_smooth).clamp(0.0001, 1.0);
        self.slow_env = sanitize_scalar(self.slow_env).clamp(0.0001, 1.0);
        (max_out_l, max_out_r)
    }
}
