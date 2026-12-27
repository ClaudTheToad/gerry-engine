//! Cytomic / Andrew Simper Linear Trapezoidal Integrated State Variable Filter (`svf.rs`).
//!
//! Reference: Andrew Simper (Cytomic), `SvfLinearTrapOptimised2.pdf`.
//! - Unconditionally modulation-stable under rapid 30-60 Hz acoustic raycast occlusion sweeps
//!   across `8_000..=192_000 Hz`.
//! - Vectorized 4-voices-wide (`F32x4`) with dirty-gated log-octave cutoff smoothing every
//!   16 samples and branchless SIMD subnormal + `NaN` + `±Inf` flushing (`< 1e-15` or `> 1e6`).
//! - Also provides `StereoBellSvf` for the `P2 Combat` bus `-4.5 dB @ 2.4 kHz (Q = 1.2)`
//!   dynamic vocal-masking spectral notch and minimum-phase HRIR synthesis.

use crate::math::{clamp_f32, db_to_linear, fast_exp2, fast_log2, fast_tan_pi};
use crate::simd::{sanitize_scalar, F32x4};

/// `log2(20400.0)` — Full-bandwidth unoccluded cutoff in log2-Hz.
pub const DEFAULT_LOG2_CUTOFF_HZ: f32 = 14.316_282;

/// Butterworth damping `k = 1 / Q = sqrt(2)` (`Q = 0.70710678`).
const BUTTERWORTH_K: f32 = core::f32::consts::SQRT_2;

/// Cutoff convergence epsilon in log2-Hz (`~0.0007%` frequency error) below which
/// `update_subquantum_coeffs` snaps to target and skips `fast_exp2` / `fast_tan_pi`.
const LOG2_FC_SNAP_EPS: f32 = 1.0e-5;

/// 4-voice SIMD State Variable Low-Pass Filter Bank (`SoA` layout).
#[repr(C, align(64))]
#[derive(Copy, Clone)]
pub struct SvfLowPassBatch4 {
    pub ic1eq: [f32; 4],
    pub ic2eq: [f32; 4],
    pub a1: [f32; 4],
    pub a2: [f32; 4],
    pub a3: [f32; 4],
    pub log2_fc_curr: [f32; 4],
    pub log2_fc_target: [f32; 4],
    /// Non-zero per lane when coefficients must be recomputed on the next sub-quantum.
    pub coeffs_dirty: [u32; 4],
}

impl SvfLowPassBatch4 {
    /// Strictly all-zero bit pattern so static voice pools reside in `.bss` (`SHT_NOBITS`).
    #[inline]
    pub const fn zeroed() -> Self {
        Self {
            ic1eq: [0.0; 4],
            ic2eq: [0.0; 4],
            a1: [0.0; 4],
            a2: [0.0; 4],
            a3: [0.0; 4],
            log2_fc_curr: [0.0; 4],
            log2_fc_target: [0.0; 4],
            coeffs_dirty: [0; 4],
        }
    }

    #[inline]
    pub const fn new_open() -> Self {
        Self {
            ic1eq: [0.0; 4],
            ic2eq: [0.0; 4],
            a1: [0.25; 4],
            a2: [0.25; 4],
            a3: [0.25; 4],
            log2_fc_curr: [DEFAULT_LOG2_CUTOFF_HZ; 4],
            log2_fc_target: [DEFAULT_LOG2_CUTOFF_HZ; 4],
            coeffs_dirty: [1; 4],
        }
    }

    /// Resets all 4 filter lanes in place without allocating a temporary stack copy.
    #[inline]
    pub fn reset_all_open(&mut self) {
        self.reset_all_open_for_max_fc(20_400.0);
    }

    /// Resets all 4 filter lanes in place, clamping initial `log2_fc` to `log2(max_fc_hz)`
    /// so low sample rates (e.g. `8 kHz`) have zero initial multi-octave deadband.
    #[inline]
    pub fn reset_all_open_for_max_fc(&mut self, max_fc_hz: f32) {
        let init_log2 = fast_log2(clamp_f32(max_fc_hz, 60.0, 20_400.0)).min(DEFAULT_LOG2_CUTOFF_HZ);
        self.ic1eq.fill(0.0);
        self.ic2eq.fill(0.0);
        self.a1.fill(0.25);
        self.a2.fill(0.25);
        self.a3.fill(0.25);
        self.log2_fc_curr.fill(init_log2);
        self.log2_fc_target.fill(init_log2);
        self.coeffs_dirty.fill(1);
    }

    #[inline(always)]
    pub fn set_target_log2_fc(&mut self, lane: usize, log2_fc: f32) {
        if !log2_fc.is_finite() {
            return;
        }
        self.log2_fc_target[lane] = log2_fc;
        if (log2_fc - self.log2_fc_curr[lane]).abs() > LOG2_FC_SNAP_EPS {
            self.coeffs_dirty[lane] = 1;
        }
    }

    #[inline(always)]
    pub fn reset_lane(&mut self, lane: usize, log2_fc: f32, inv_sample_rate: f32, max_fc_hz: f32) {
        let max_log2 = fast_log2(clamp_f32(max_fc_hz, 60.0, 20_400.0));
        let clamped_log2 = clamp_f32(log2_fc, fast_log2(60.0), max_log2);
        self.ic1eq[lane] = 0.0;
        self.ic2eq[lane] = 0.0;
        self.log2_fc_curr[lane] = clamped_log2;
        self.log2_fc_target[lane] = clamped_log2;
        let fc = clamp_f32(fast_exp2(clamped_log2), 60.0, max_fc_hz);
        let g = fast_tan_pi(fc * inv_sample_rate);
        let a1 = 1.0 / (1.0 + g * (g + BUTTERWORTH_K));
        let a2 = g * a1;
        let a3 = g * a2;
        self.a1[lane] = a1;
        self.a2[lane] = a2;
        self.a3[lane] = a3;
        self.coeffs_dirty[lane] = 0;
    }

    /// Control-rate update executed once every 16-sample sub-quantum (`3 kHz` @ 48 kHz):
    /// 1. Fast-exits in 4 cycles if all 4 lanes have converged and coefficients are valid.
    /// 2. Smooths `log2(fc)` perceptually across octaves (`beta` for `tau = 20 ms`).
    /// 3. Updates trapezoidal coefficients `(a1, a2, a3)` for all 4 voices in SIMD.
    #[inline(always)]
    pub fn update_subquantum_coeffs(&mut self, beta: f32, inv_sample_rate: f32, max_fc_hz: f32) {
        let any_dirty = (self.coeffs_dirty[0]
            | self.coeffs_dirty[1]
            | self.coeffs_dirty[2]
            | self.coeffs_dirty[3])
            != 0;
        if !any_dirty
            && (self.log2_fc_target[0] - self.log2_fc_curr[0]).abs() <= LOG2_FC_SNAP_EPS
            && (self.log2_fc_target[1] - self.log2_fc_curr[1]).abs() <= LOG2_FC_SNAP_EPS
            && (self.log2_fc_target[2] - self.log2_fc_curr[2]).abs() <= LOG2_FC_SNAP_EPS
            && (self.log2_fc_target[3] - self.log2_fc_curr[3]).abs() <= LOG2_FC_SNAP_EPS
        {
            return;
        }

        let curr = F32x4::load_array(&self.log2_fc_curr);
        let target = F32x4::load_array(&self.log2_fc_target);
        let next_log2 = curr.add(target.sub(curr).mul(F32x4::splat(beta)));
        next_log2.store_array(&mut self.log2_fc_curr);

        let mut g_arr = [0.0f32; 4];
        let mut lane = 0;
        while lane < 4 {
            let diff = (self.log2_fc_target[lane] - self.log2_fc_curr[lane]).abs();
            if diff <= LOG2_FC_SNAP_EPS {
                self.log2_fc_curr[lane] = self.log2_fc_target[lane];
                self.coeffs_dirty[lane] = 0;
            } else {
                self.coeffs_dirty[lane] = 1;
            }
            let fc = clamp_f32(fast_exp2(self.log2_fc_curr[lane]), 60.0, max_fc_hz);
            g_arr[lane] = fast_tan_pi(fc * inv_sample_rate);
            lane += 1;
        }

        let g = F32x4::load_array(&g_arr);
        let one = F32x4::splat(1.0);
        let k = F32x4::splat(BUTTERWORTH_K);
        // a1 = 1 / (1 + g * (g + k)), a2 = g * a1, a3 = g * a2
        let denom = one.add(g.mul(g.add(k)));
        let a1 = one.div(denom);
        let a2 = g.mul(a1);
        let a3 = g.mul(a2);

        a1.store_array(&mut self.a1);
        a2.store_array(&mut self.a2);
        a3.store_array(&mut self.a3);
    }

    /// Processes a 16-sample sub-quantum across 4 voices simultaneously in registers,
    /// then flushes subnormal precursors (`< 1e-15`), `NaN`s, and `±Inf` in branchless SIMD.
    #[inline(always)]
    pub fn process_subquantum_16(&mut self, samples_x4: &mut [F32x4; 16]) {
        let a1 = F32x4::load_array(&self.a1);
        let a2 = F32x4::load_array(&self.a2);
        let a3 = F32x4::load_array(&self.a3);
        let mut s1 = F32x4::load_array(&self.ic1eq);
        let mut s2 = F32x4::load_array(&self.ic2eq);

        for sample in samples_x4.iter_mut() {
            let v0 = sample.sanitize();
            let v3 = v0.sub(s2);
            let a2_s1 = a2.mul(s1);
            let v1 = a1.mul(s1).add(a2.mul(v3));
            let v2 = s2.add(a2_s1).add(a3.mul(v3));
            s1 = v1.add(v1).sub(s1);
            s2 = v2.add(v2).sub(s2);
            *sample = v2; // 12 dB/oct low-pass node
        }

        // Proof: |z_p|_min^16 = 0.4142^16 = 7.46e-7 -> states >= 1e-15 never drop below 7.46e-22 >> 1.175e-38.
        s1.sanitize().store_array(&mut self.ic1eq);
        s2.sanitize().store_array(&mut self.ic2eq);
    }
}

/// Stereo Cytomic Trapezoidal Bell/Notch SVF for dynamic vocal-presence spectral carving
/// on the `P2 Combat` bus (`-4.5 dB @ 2400 Hz, Q = 1.2` driven by `P0 Dialogue` envelope)
/// and minimum-phase pinna/concha/torso HRIR synthesis.
#[repr(C)]
#[derive(Copy, Clone)]
pub struct StereoBellSvf {
    ic1_l: f32,
    ic2_l: f32,
    ic1_r: f32,
    ic2_r: f32,
    a1: f32,
    a2: f32,
    a3: f32,
    m1: f32,
    last_center_hz: f32,
    last_q: f32,
    last_gain_db: f32,
    last_inv_sr: f32,
    initialized: bool,
}

impl StereoBellSvf {
    /// Strictly all-zero `.bss` constructor.
    #[inline]
    pub const fn new() -> Self {
        Self {
            ic1_l: 0.0,
            ic2_l: 0.0,
            ic1_r: 0.0,
            ic2_r: 0.0,
            a1: 0.0,
            a2: 0.0,
            a3: 0.0,
            m1: 0.0,
            last_center_hz: 0.0,
            last_q: 0.0,
            last_gain_db: 0.0,
            last_inv_sr: 0.0,
            initialized: false,
        }
    }

    /// Updates bell/peaking coefficients for center `center_hz`, `q`, and `gain_db`.
    /// Per Simper Cytomic `SvfLinearTrapOptimised2` Bell formula:
    /// `A = 10^(gain_db / 40)`, `g = tan(pi * fc / fs)`, `k = 1 / (Q * A)`,
    /// `m0 = 1, m1 = k * (A^2 - 1), m2 = 0`, `out = v0 + m1 * v1`.
    #[inline(always)]
    pub fn set_bell(&mut self, center_hz: f32, q: f32, gain_db: f32, inv_sample_rate: f32) {
        if self.initialized
            && (gain_db - self.last_gain_db).abs() < 1.0e-4
            && (center_hz - self.last_center_hz).abs() < 1.0e-3
            && (q - self.last_q).abs() < 1.0e-4
            && (inv_sample_rate - self.last_inv_sr).abs() < 1.0e-9
        {
            return;
        }
        let safe_q = if q > 0.1 { q } else { 0.1 };
        let a_amp = db_to_linear(gain_db * 0.5); // 10^(db/40) = (10^(db/20))^0.5
        let norm_fc = clamp_f32(center_hz * inv_sample_rate, 0.000_5, 0.44);
        let g = fast_tan_pi(norm_fc);
        let k = 1.0 / (safe_q * if a_amp > 0.05 { a_amp } else { 0.05 });
        let a1 = 1.0 / (1.0 + g * (g + k));
        self.a1 = a1;
        self.a2 = g * a1;
        self.a3 = g * self.a2;
        self.m1 = k * (a_amp * a_amp - 1.0);
        self.last_center_hz = center_hz;
        self.last_q = q;
        self.last_gain_db = gain_db;
        self.last_inv_sr = inv_sample_rate;
        self.initialized = true;
    }

    /// Returns `false` when the bell is at unity (`|m1| < 1e-6`) and all states are zero.
    #[inline(always)]
    pub fn is_active(&self) -> bool {
        self.m1.abs() >= 1.0e-6
            || self.ic1_l != 0.0
            || self.ic2_l != 0.0
            || self.ic1_r != 0.0
            || self.ic2_r != 0.0
    }

    #[inline(always)]
    pub fn process_mono_sample(&mut self, in_x: f32) -> f32 {
        let x = sanitize_scalar(in_x);
        let v3 = x - self.ic2_l;
        let v1 = self.a1 * self.ic1_l + self.a2 * v3;
        let v2 = self.ic2_l + self.a2 * self.ic1_l + self.a3 * v3;
        self.ic1_l = v1 + v1 - self.ic1_l;
        self.ic2_l = v2 + v2 - self.ic2_l;
        x + self.m1 * v1
    }

    #[inline(always)]
    pub fn process_stereo_sample(&mut self, in_l: f32, in_r: f32) -> (f32, f32) {
        let xl = sanitize_scalar(in_l);
        let xr = sanitize_scalar(in_r);

        let v3_l = xl - self.ic2_l;
        let v1_l = self.a1 * self.ic1_l + self.a2 * v3_l;
        let v2_l = self.ic2_l + self.a2 * self.ic1_l + self.a3 * v3_l;
        self.ic1_l = v1_l + v1_l - self.ic1_l;
        self.ic2_l = v2_l + v2_l - self.ic2_l;

        let v3_r = xr - self.ic2_r;
        let v1_r = self.a1 * self.ic1_r + self.a2 * v3_r;
        let v2_r = self.ic2_r + self.a2 * self.ic1_r + self.a3 * v3_r;
        self.ic1_r = v1_r + v1_r - self.ic1_r;
        self.ic2_r = v2_r + v2_r - self.ic2_r;

        (xl + self.m1 * v1_l, xr + self.m1 * v1_r)
    }

    #[inline(always)]
    pub fn sanitize_states(&mut self) {
        self.ic1_l = sanitize_scalar(self.ic1_l);
        self.ic2_l = sanitize_scalar(self.ic2_l);
        self.ic1_r = sanitize_scalar(self.ic1_r);
        self.ic2_r = sanitize_scalar(self.ic2_r);
    }
}

impl Default for StereoBellSvf {
    #[inline]
    fn default() -> Self {
        Self::new()
    }
}
