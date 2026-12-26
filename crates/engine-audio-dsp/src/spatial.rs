//! 3D Binaural Spatializer: Hybrid Listener, Pole-Safe Woodworth Spherical-Head ITD (`< 1.5 kHz`),
//! Duplex-Theory ILD + Cranial Head-Shadow Shelf (`> 1.5 kHz`), Elevation Pinna Cues with
//! Hysteresis & Top-8 Priority Direct $O(1)$ 3-Biquad Minimum-Phase Cytomic HRIR Bank (`spatial.rs`).

use crate::math::{
    clamp_f32, db_to_linear, fast_asin_nonneg, fast_atan2, fast_cos, fast_log2, fast_sin,
    fast_sqrt, fast_tan_pi,
};
use crate::simd::sanitize_scalar;
use crate::svf::DEFAULT_LOG2_CUTOFF_HZ;
use core::f32::consts::TAU;

/// Human average effective head radius `a = 0.0875 m` divided by speed of sound `c = 343.0 m/s`.
const WOODWORTH_HEAD_A_OVER_C: f32 = 0.0875 / 343.0; // 0.000255102 s (max ITD = 0.6558 ms)

/// Distance model constants (meters). `engine-audio-dsp` is the sole authority for distance rolloff.
const REF_DISTANCE_M: f32 = 1.5;
const MAX_DISTANCE_M: f32 = 120.0;

/// Maximum ITD delay in samples (`128.0` covers `0.6558 ms * 192 kHz = 125.92` without clipping).
pub const MAX_ITD_DELAY_SAMPLES: f32 = 128.0;

/// Elevation hysteresis band (`±0.03` around `±0.35`) preventing bin chatter near `±20.5°`.
const ELEV_ENTER_THRESH: f32 = 0.38;
const ELEV_EXIT_THRESH: f32 = 0.32;

/// Pole azimuth-snap hysteresis band (`±0.03` around `0.15`) preventing zenith/nadir chatter.
const POLE_ENTER_HORIZ: f32 = 0.12;
const POLE_EXIT_HORIZ: f32 = 0.18;

#[derive(Copy, Clone)]
pub struct ListenerState {
    pub pos: [f32; 3],
    pub rot_quat: [f32; 4],
    pub right: [f32; 3],
    pub up: [f32; 3],
    pub forward: [f32; 3],
}

impl ListenerState {
    /// Strictly all-zero `.bss` constructor (call `reset()` inside `dsp_init`).
    #[inline]
    pub const fn zeroed() -> Self {
        Self {
            pos: [0.0; 3],
            rot_quat: [0.0; 4],
            right: [0.0; 3],
            up: [0.0; 3],
            forward: [0.0; 3],
        }
    }

    #[inline]
    pub const fn new() -> Self {
        Self {
            pos: [0.0, 0.0, 0.0],
            rot_quat: [0.0, 0.0, 0.0, 1.0],
            right: [1.0, 0.0, 0.0],
            up: [0.0, 1.0, 0.0],
            forward: [0.0, 0.0, -1.0],
        }
    }

    #[inline]
    pub fn reset(&mut self) {
        *self = Self::new();
    }

    #[inline]
    pub fn set_pos(&mut self, pos: [f32; 3]) {
        if pos[0].is_finite() && pos[1].is_finite() && pos[2].is_finite() {
            self.pos = pos;
        }
    }

    /// Updates orthonormal camera basis (`right = +X`, `up = +Y`, `forward = -Z` rotated by `q`,
    /// matching Three.js / `glam` / Rapier3D right-handed Y-up convention).
    pub fn set_rot_quat(&mut self, q: [f32; 4]) {
        if !(q[0].is_finite() && q[1].is_finite() && q[2].is_finite() && q[3].is_finite()) {
            return;
        }
        let norm_sq = q[0] * q[0] + q[1] * q[1] + q[2] * q[2] + q[3] * q[3];
        if norm_sq < 1.0e-8 {
            return;
        }
        let inv_n = 1.0 / fast_sqrt(norm_sq);
        let x = q[0] * inv_n;
        let y = q[1] * inv_n;
        let z = q[2] * inv_n;
        let w = q[3] * inv_n;
        self.rot_quat = [x, y, z, w];

        let xx = x * x;
        let yy = y * y;
        let zz = z * z;
        let xy = x * y;
        let xz = x * z;
        let yz = y * z;
        let wx = w * x;
        let wy = w * y;
        let wz = w * z;

        // Column 0 (+X): Right
        self.right = [1.0 - 2.0 * (yy + zz), 2.0 * (xy + wz), 2.0 * (xz - wy)];
        // Column 1 (+Y): Up
        self.up = [2.0 * (xy - wz), 1.0 - 2.0 * (xx + zz), 2.0 * (yz + wx)];
        // Negated Column 2 (-Z): Forward (Three.js / Rapier camera convention)
        self.forward = [-2.0 * (xz + wy), -2.0 * (yz - wx), -(1.0 - 2.0 * (xx + yy))];
    }
}

impl Default for ListenerState {
    #[inline]
    fn default() -> Self {
        Self::new()
    }
}

#[derive(Copy, Clone)]
pub struct ComputedSpatialTargets {
    pub gain_l: f32,
    pub gain_r: f32,
    pub reverb_gain: f32,
    pub delay_l_samples: f32,
    pub delay_r_samples: f32,
    pub shadow_mix_l: f32,
    pub shadow_mix_r: f32,
    pub log2_fc_target: f32,
    pub hrtf_index: u8,
}

/// Evaluates full 3D psychoacoustic parameters for one spatial emitter relative to `listener`.
///
/// Pass `prev_hrtf_index` (`Some(idx)` for updates, `None` for initial spawn) to apply
/// `±0.03` elevation and pole-azimuth hysteresis and eliminate boundary bin chatter.
#[allow(clippy::too_many_arguments)]
pub fn compute_3d_spatial_targets(
    listener: &ListenerState,
    src_pos: [f32; 3],
    base_gain: f32,
    obstruction: f32,
    occlusion: f32,
    reverb_send: f32,
    sample_rate_hz: f32,
    prev_hrtf_index: Option<u8>,
) -> ComputedSpatialTargets {
    // Sanitize non-finite source coordinates consistently to world origin `[0, 0, 0]`
    // before computing relative offset (never snap NaN emitters on top of listener!).
    let sx = if src_pos[0].is_finite() {
        src_pos[0]
    } else {
        0.0
    };
    let sy = if src_pos[1].is_finite() {
        src_pos[1]
    } else {
        0.0
    };
    let sz = if src_pos[2].is_finite() {
        src_pos[2]
    } else {
        0.0
    };
    let dx = sx - listener.pos[0];
    let dy = sy - listener.pos[1];
    let dz = sz - listener.pos[2];

    let dist_sq = dx * dx + dy * dy + dz * dz;
    let dist = fast_sqrt(dist_sq);
    let inv_dist = if dist > 1.0e-4 { 1.0 / dist } else { 0.0 };

    // Project onto listener 3D orthonormal basis
    let x_right = dx * listener.right[0] + dy * listener.right[1] + dz * listener.right[2];
    let y_up = dx * listener.up[0] + dy * listener.up[1] + dz * listener.up[2];
    let z_fwd = dx * listener.forward[0] + dy * listener.forward[1] + dz * listener.forward[2];

    // Single-authority clamped inverse-distance attenuation + smooth zero rolloff at MAX_DISTANCE_M
    let eff_d = if dist > REF_DISTANCE_M {
        dist
    } else {
        REF_DISTANCE_M
    };
    let inv_att = REF_DISTANCE_M / eff_d;
    let far_fade = clamp_f32(1.0 - (dist / MAX_DISTANCE_M), 0.0, 1.0);
    let dist_gain = inv_att * far_fade;

    // Pole-safe interaural lateral sine `sin_lat = x_right / dist` (C^1 continuous overhead/underfoot)
    let sin_lat = clamp_f32(x_right * inv_dist, -1.0, 1.0);
    let sin_elev = clamp_f32(y_up * inv_dist, -1.0, 1.0);

    let horiz_sq = x_right * x_right + z_fwd * z_fwd;
    let horiz_dist = fast_sqrt(horiz_sq);
    let horiz_weight = clamp_f32(horiz_dist * inv_dist, 0.0, 1.0);
    let (sin_az, cos_az) = if horiz_dist > 1.0e-4 {
        (
            clamp_f32(x_right / horiz_dist, -1.0, 1.0),
            clamp_f32(z_fwd / horiz_dist, -1.0, 1.0),
        )
    } else {
        (0.0, 1.0)
    };

    // Near-field dual-mono spread (prevents hard in-head lateralization at dist < 1.75 m)
    let spread = clamp_f32((dist - 0.25) * (1.0 / 1.50), 0.0, 1.0);
    let panned_lat = sin_lat * spread;
    let abs_lat = if panned_lat < 0.0 {
        -panned_lat
    } else {
        panned_lat
    };

    // Duplex Theory ILD:
    // Broadband contralateral floor raised to `0.75` (`-2.5 dB` LF diffraction around head at ±90°,
    // normalized to constant energy `L^2 + R^2 = 1`), while the `1.5 kHz` cranial head-shadow shelf
    // (`shadow_mix = 0.88 * abs_lat`) supplies realistic `-12..-18 dB` HF ILD!
    let contra_raw = 1.0 - 0.25 * abs_lat;
    let norm = 1.0 / fast_sqrt(1.0 + contra_raw * contra_raw);
    let ipsi_gain = norm;
    let contra_gain = contra_raw * norm;
    let (pan_l, pan_r) = if panned_lat < 0.0 {
        (ipsi_gain, contra_gain)
    } else {
        (contra_gain, ipsi_gain)
    };

    // Woodworth-Schlosberg spherical-head ITD (< 1.5 kHz localization cue), pole-safe via `abs_lat`
    let itd_samples = clamp_f32(
        WOODWORTH_HEAD_A_OVER_C * (abs_lat + fast_asin_nonneg(abs_lat)) * sample_rate_hz,
        0.0,
        MAX_ITD_DELAY_SAMPLES,
    );
    let shadow_depth = 0.88 * abs_lat;
    let (delay_l_samples, delay_r_samples, shadow_mix_l, shadow_mix_r) = if panned_lat < 0.0 {
        // Source on Left -> Left ear arrives at 0 ITD; Right (contralateral) ear delayed & head-shadowed
        (0.0, itd_samples, 0.0, shadow_depth)
    } else {
        // Source on Right -> Right ear arrives at 0 ITD; Left (contralateral) ear delayed & head-shadowed
        (itd_samples, 0.0, shadow_depth, 0.0)
    };

    // Physical & Psychoacoustic Obstruction vs Occlusion Separation:
    // 1. Obstruction (0..1): Direct LPF 20.4 kHz -> 801 Hz (-4.67 oct), direct -6 dB, Reverb Send UNFILTERED!
    // 2. Occlusion (0..1): Direct LPF 20.4 kHz -> 351 Hz (-5.86 oct <= 500 Hz), direct -18 dB, Reverb Send -9 dB & muffled!
    let obs = clamp_f32(obstruction, 0.0, 1.0);
    let occ = clamp_f32(occlusion, 0.0, 1.0);
    let obs_only = obs * (1.0 - occ);

    // Rear-hemisphere pinna shadow (-0.48 oct when behind on horizontal plane, smoothly fading at poles)
    let rear_factor = if cos_az < 0.0 {
        -cos_az * horiz_weight
    } else {
        0.0
    };
    let rear_oct_drop = 0.48 * rear_factor * spread;
    // Atmospheric HF absorption (-0.012 oct/m)
    let air_oct_drop = 0.012 * dist;

    let total_oct_drop = 4.67 * obs_only + 5.86 * occ + rear_oct_drop + air_oct_drop;
    let min_log2 = fast_log2(250.0); // ~7.96578
    let max_log2 =
        fast_log2(clamp_f32(0.44 * sample_rate_hz, 2_000.0, 20_400.0)).min(DEFAULT_LOG2_CUTOFF_HZ);
    let log2_fc_target = clamp_f32(DEFAULT_LOG2_CUTOFF_HZ - total_oct_drop, min_log2, max_log2);

    let direct_occ_atten = (1.0 - 0.4988 * obs_only) * db_to_linear(-18.0 * occ);
    let rev_occ_atten = db_to_linear(-9.0 * occ); // Obstruction does NOT attenuate reverb!

    let clean_base = clamp_f32(base_gain, 0.0, 2.0);
    let direct_amp = clean_base * dist_gain * direct_occ_atten;
    // Reverb gain intentionally omits `inv_att` so Direct-to-Reverb ratio cues physical distance.
    let reverb_gain = clean_base * clamp_f32(reverb_send, 0.0, 1.0) * far_fade * rev_occ_atten;

    // Quantize elevation (3 bands: 0=Low, 1=Level, 2=High) × 24 azimuth sectors (`0..71`)
    // with `±0.03` hysteresis on elevation and zenith/nadir pole thresholds.
    let elev_bin: u8 = match prev_hrtf_index.map(|p| p / (HRTF_AZIMUTH_BINS as u8)) {
        Some(0) => {
            if sin_elev > ELEV_ENTER_THRESH {
                2
            } else if sin_elev > -ELEV_EXIT_THRESH {
                1
            } else {
                0
            }
        }
        Some(2) => {
            if sin_elev < -ELEV_ENTER_THRESH {
                0
            } else if sin_elev < ELEV_EXIT_THRESH {
                1
            } else {
                2
            }
        }
        Some(_) => {
            if sin_elev < -ELEV_ENTER_THRESH {
                0
            } else if sin_elev > ELEV_ENTER_THRESH {
                2
            } else {
                1
            }
        }
        None => {
            if sin_elev < -0.35 {
                0
            } else if sin_elev > 0.35 {
                2
            } else {
                1
            }
        }
    };

    let prev_az = prev_hrtf_index.map(|p| p % (HRTF_AZIMUTH_BINS as u8));
    let in_pole = match prev_az {
        Some(0) => horiz_weight < POLE_EXIT_HORIZ,
        Some(_) => horiz_weight < POLE_ENTER_HORIZ,
        None => horiz_weight < 0.15,
    };
    let az_sector = if in_pole {
        0
    } else {
        quantize_azimuth_24(sin_az, cos_az)
    };
    let hrtf_index = elev_bin * (HRTF_AZIMUTH_BINS as u8) + az_sector;

    ComputedSpatialTargets {
        gain_l: direct_amp * pan_l,
        gain_r: direct_amp * pan_r,
        reverb_gain,
        delay_l_samples,
        delay_r_samples,
        shadow_mix_l,
        shadow_mix_r,
        log2_fc_target,
        hrtf_index,
    }
}

/// Maps `(sin_az, cos_az)` to one of 24 15-degree sectors (`0 = Front`, `6 = +90 Right`,
/// `12 = Rear`, `18 = -90 Left`) in $O(1)$ using `fast_atan2`.
#[inline]
pub fn quantize_azimuth_24(sin_az: f32, cos_az: f32) -> u8 {
    let ang = fast_atan2(sin_az, cos_az); // [-PI, PI], 0 = Front, +PI/2 = Right
    let scaled = ang * ((HRTF_AZIMUTH_BINS as f32) / TAU) + (HRTF_AZIMUTH_BINS as f32) + 0.5;
    ((scaled as usize) % HRTF_AZIMUTH_BINS) as u8
}

/// 3-Elevation × 24-Azimuth (`72` directions) × Stereo × 3-Stage Direct Minimum-Phase
/// Cytomic Bell HRIR Bank used in series after Thiran Woodworth ITD for the Top-8 3D voices.
pub const HRTF_ELEVATION_BINS: usize = 3;
pub const HRTF_AZIMUTH_BINS: usize = 24;
pub const HRTF_TOTAL_BINS: usize = HRTF_ELEVATION_BINS * HRTF_AZIMUTH_BINS; // 72
pub const HRTF_BIQUAD_STAGES: usize = 3;

/// Canonical Cytomic Bell SVF design parameters `(g, k, m1)` for one HRIR spectral stage.
/// Smoothing `(g, k, m1)` directly guarantees exact passivity and unconditional stability
/// at every intermediate sub-quantum crossfade point across `8_000..=192_000 Hz`.
#[repr(C)]
#[derive(Copy, Clone)]
pub struct HrtfBellTarget {
    pub g: f32,
    pub k: f32,
    pub m1: f32,
}

impl HrtfBellTarget {
    #[inline]
    pub const fn zeroed() -> Self {
        Self {
            g: 0.0,
            k: 0.0,
            m1: 0.0,
        }
    }

    #[inline]
    fn from_bell(center_hz: f32, q: f32, gain_db: f32, inv_sr: f32) -> Self {
        let safe_q = if q > 0.1 { q } else { 0.1 };
        let a_amp = db_to_linear(gain_db * 0.5);
        let norm_fc = clamp_f32(center_hz * inv_sr, 0.000_5, 0.44);
        let g = fast_tan_pi(norm_fc);
        let k = 1.0 / (safe_q * if a_amp > 0.05 { a_amp } else { 0.05 });
        let m1 = k * (a_amp * a_amp - 1.0);
        Self { g, k, m1 }
    }

    /// Exact digital bilinear magnitude squared `|H(j * omega)|^2` evaluated at `s_d = j * tan(pi * f / fs)`.
    #[inline]
    fn mag_sq_at_tan(&self, tan_w: f32) -> f32 {
        // H_bell(j*w_d) = ((g^2 - w_d^2) + j * (k + m1) * g * w_d) / ((g^2 - w_d^2) + j * k * g * w_d)
        let re = self.g * self.g - tan_w * tan_w;
        let gw = self.g * tan_w;
        let im_num = (self.k + self.m1) * gw;
        let im_den = self.k * gw;
        let den = re * re + im_den * im_den;
        if den > 1.0e-18 {
            (re * re + im_num * im_num) / den
        } else {
            1.0
        }
    }
}

/// Target 3-stage Cytomic Bell HRIR parameters + exact `|H(200 Hz)| == 1.0` passband normalization
/// for one `(direction, ear)`.
#[repr(C)]
#[derive(Copy, Clone)]
pub struct HrtfEarTarget {
    pub stages: [HrtfBellTarget; HRTF_BIQUAD_STAGES],
    pub lf_norm: f32,
}

impl HrtfEarTarget {
    #[inline]
    pub const fn zeroed() -> Self {
        Self {
            stages: [HrtfBellTarget::zeroed(); HRTF_BIQUAD_STAGES],
            lf_norm: 0.0,
        }
    }
}

/// Per-voice direct $O(1)$ 3-biquad stereo minimum-phase Cytomic HRIR filter state (`.bss`-zeroed).
///
/// Smoothly slews `(g, k, m1, lf_norm)` every 16-sample sub-quantum toward the active direction's
/// `HrtfEarTarget`, recomputing exact passive trapezoidal coefficients `(a1, a2, a3)` only while
/// dirty, and flushes all 12 integrator states every 16 samples to eliminate subnormals.
#[repr(C)]
#[derive(Copy, Clone)]
pub struct HrtfBiquadVoiceState {
    pub ic1: [[f32; HRTF_BIQUAD_STAGES]; 2],
    pub ic2: [[f32; HRTF_BIQUAD_STAGES]; 2],
    pub g: [[f32; HRTF_BIQUAD_STAGES]; 2],
    pub k: [[f32; HRTF_BIQUAD_STAGES]; 2],
    pub m1: [[f32; HRTF_BIQUAD_STAGES]; 2],
    pub a1: [[f32; HRTF_BIQUAD_STAGES]; 2],
    pub a2: [[f32; HRTF_BIQUAD_STAGES]; 2],
    pub a3: [[f32; HRTF_BIQUAD_STAGES]; 2],
    pub lf_norm: [f32; 2],
    pub dirty: bool,
}

impl HrtfBiquadVoiceState {
    #[inline]
    pub const fn zeroed() -> Self {
        Self {
            ic1: [[0.0; HRTF_BIQUAD_STAGES]; 2],
            ic2: [[0.0; HRTF_BIQUAD_STAGES]; 2],
            g: [[0.0; HRTF_BIQUAD_STAGES]; 2],
            k: [[0.0; HRTF_BIQUAD_STAGES]; 2],
            m1: [[0.0; HRTF_BIQUAD_STAGES]; 2],
            a1: [[0.0; HRTF_BIQUAD_STAGES]; 2],
            a2: [[0.0; HRTF_BIQUAD_STAGES]; 2],
            a3: [[0.0; HRTF_BIQUAD_STAGES]; 2],
            lf_norm: [0.0; 2],
            dirty: false,
        }
    }

    #[inline]
    pub fn reset_zero(&mut self) {
        *self = Self::zeroed();
    }

    /// Snaps coefficients cleanly to `target` and clears integrator states (used on voice spawn).
    #[inline]
    pub fn snap_to(&mut self, target: &[HrtfEarTarget; 2]) {
        self.ic1 = [[0.0; HRTF_BIQUAD_STAGES]; 2];
        self.ic2 = [[0.0; HRTF_BIQUAD_STAGES]; 2];
        for (ear, ear_t) in target.iter().enumerate() {
            for s in 0..HRTF_BIQUAD_STAGES {
                let st = ear_t.stages[s];
                self.g[ear][s] = st.g;
                self.k[ear][s] = st.k;
                self.m1[ear][s] = st.m1;
                let a1 = 1.0 / (1.0 + st.g * (st.g + st.k));
                let a2 = st.g * a1;
                let a3 = st.g * a2;
                self.a1[ear][s] = a1;
                self.a2[ear][s] = a2;
                self.a3[ear][s] = a3;
            }
            self.lf_norm[ear] = ear_t.lf_norm;
        }
        self.dirty = false;
    }

    /// Sub-quantum control-rate coefficient smoother (`beta` ~ 8 ms). Skips in 1 branch when converged.
    #[inline(always)]
    pub fn update_subquantum(&mut self, target: &[HrtfEarTarget; 2], beta: f32) {
        if !self.dirty {
            return;
        }
        const SNAP_EPS: f32 = 1.0e-5;
        let mut still_dirty = false;
        for (ear, ear_t) in target.iter().enumerate() {
            for s in 0..HRTF_BIQUAD_STAGES {
                let st = ear_t.stages[s];
                let mut g = self.g[ear][s] + beta * (st.g - self.g[ear][s]);
                let mut k = self.k[ear][s] + beta * (st.k - self.k[ear][s]);
                let mut m1 = self.m1[ear][s] + beta * (st.m1 - self.m1[ear][s]);
                if (st.g - g).abs() <= SNAP_EPS
                    && (st.k - k).abs() <= SNAP_EPS
                    && (st.m1 - m1).abs() <= SNAP_EPS
                {
                    g = st.g;
                    k = st.k;
                    m1 = st.m1;
                } else {
                    still_dirty = true;
                }
                self.g[ear][s] = g;
                self.k[ear][s] = k;
                self.m1[ear][s] = m1;
                let a1 = 1.0 / (1.0 + g * (g + k));
                let a2 = g * a1;
                let a3 = g * a2;
                self.a1[ear][s] = a1;
                self.a2[ear][s] = a2;
                self.a3[ear][s] = a3;
            }
            let mut ln = self.lf_norm[ear] + beta * (ear_t.lf_norm - self.lf_norm[ear]);
            if (ear_t.lf_norm - ln).abs() <= SNAP_EPS {
                ln = ear_t.lf_norm;
            } else {
                still_dirty = true;
            }
            self.lf_norm[ear] = ln;
        }
        self.dirty = still_dirty;
    }

    /// Processes one post-Thiran-ITD stereo pair `(in_l, in_r)` through the 3-stage minimum-phase
    /// Cytomic Bell cascade in $O(1)$ per sample with zero FIR truncation at any sample rate.
    #[inline(always)]
    pub fn process_stereo_sample(&mut self, in_l: f32, in_r: f32) -> (f32, f32) {
        let mut xl = in_l;
        let mut xr = in_r;

        let mut s = 0usize;
        while s < HRTF_BIQUAD_STAGES {
            let v3_l = xl - self.ic2[0][s];
            let v1_l = self.a1[0][s] * self.ic1[0][s] + self.a2[0][s] * v3_l;
            let v2_l = self.ic2[0][s] + self.a2[0][s] * self.ic1[0][s] + self.a3[0][s] * v3_l;
            self.ic1[0][s] = v1_l + v1_l - self.ic1[0][s];
            self.ic2[0][s] = v2_l + v2_l - self.ic2[0][s];
            xl += self.m1[0][s] * v1_l;

            let v3_r = xr - self.ic2[1][s];
            let v1_r = self.a1[1][s] * self.ic1[1][s] + self.a2[1][s] * v3_r;
            let v2_r = self.ic2[1][s] + self.a2[1][s] * self.ic1[1][s] + self.a3[1][s] * v3_r;
            self.ic1[1][s] = v1_r + v1_r - self.ic1[1][s];
            self.ic2[1][s] = v2_r + v2_r - self.ic2[1][s];
            xr += self.m1[1][s] * v1_r;

            s += 1;
        }

        (xl * self.lf_norm[0], xr * self.lf_norm[1])
    }

    #[inline(always)]
    pub fn sanitize_states(&mut self) {
        for ear in 0..2 {
            for s in 0..HRTF_BIQUAD_STAGES {
                self.ic1[ear][s] = sanitize_scalar(self.ic1[ear][s]);
                self.ic2[ear][s] = sanitize_scalar(self.ic2[ear][s]);
            }
        }
    }
}

/// 3-Elevation × 24-Azimuth (`72` directions) × Stereo 3-Stage Minimum-Phase Cytomic Bell
/// Parametric HRIR Coefficient Bank (sample-rate invariant across `8_000..=192_000 Hz`).
#[repr(C, align(64))]
pub struct MagLsHrtfBank {
    pub targets: [[HrtfEarTarget; 2]; HRTF_TOTAL_BINS],
}

impl MagLsHrtfBank {
    #[inline]
    pub const fn zeroed() -> Self {
        Self {
            targets: [[HrtfEarTarget::zeroed(); 2]; HRTF_TOTAL_BINS],
        }
    }

    /// Precomputes exact sample-rate-invariant (`8_000..=192_000 Hz`) minimum-phase 3-stage
    /// Cytomic Bell HRIR parameters (concha resonance, `-8..-14 dB` elevation-dependent pinna
    /// spectral notch at `6.2 / 7.8 / 9.6 kHz`, and below-horizon `1.8 kHz` torso bounce)
    /// normalized analytically to exact `|H(200 Hz)| == 1.0` (`< 0.02 dB` DC/LF spread).
    pub fn init(&mut self, sample_rate_hz: f32) {
        let sr = clamp_f32(sample_rate_hz, 8_000.0, 192_000.0);
        let inv_sr = 1.0 / sr;
        let nyq_guard_hz = 0.42 * sr;
        let tan_200 = fast_tan_pi(200.0 * inv_sr);

        // Elevation parameters: (sin_elev, pinna_notch_hz, concha_high_boost_db, torso_boost_db)
        let elev_specs: [(f32, f32, f32, f32); HRTF_ELEVATION_BINS] = [
            (-0.707, 6_200.0, -1.0, 2.5), // Low (-45 deg): 6.2 kHz pinna notch + 1.8 kHz torso bounce
            (0.0, 7_800.0, 0.0, 0.0),     // Level (0 deg): 7.8 kHz canonical horizontal pinna notch
            (0.707, 9_600.0, 1.5, 0.0),   // High (+45 deg): 9.6 kHz elevated notch + presence lift
        ];

        for (e_idx, &(sin_el, notch_hz_raw, high_boost_db, torso_db)) in
            elev_specs.iter().enumerate()
        {
            let cos_el = fast_sqrt(clamp_f32(1.0 - sin_el * sin_el, 0.0, 1.0));
            let notch_active = notch_hz_raw <= nyq_guard_hz;
            let notch_hz = clamp_f32(notch_hz_raw, 1_500.0, nyq_guard_hz);
            let concha_hz = clamp_f32(3_200.0 + 400.0 * sin_el, 1_200.0, nyq_guard_hz);
            let torso_hz = clamp_f32(1_800.0, 600.0, nyq_guard_hz);

            for sec in 0..HRTF_AZIMUTH_BINS {
                let az = (sec as f32) * (TAU / (HRTF_AZIMUTH_BINS as f32));
                let sin_az = fast_sin(az) * cos_el;
                let cos_az = fast_cos(az) * cos_el;
                let bin = e_idx * HRTF_AZIMUTH_BINS + sec;

                for ear in 0..2 {
                    let ear_sign = if ear == 0 { -1.0 } else { 1.0 };
                    let ipsi = sin_az * ear_sign;

                    let concha_db = 2.4 * ipsi + 1.2 * cos_az + high_boost_db;
                    // Realistic -8..-14 dB pinna spectral notch (deepest for lateral/rear incidence)
                    let pinna_notch_db = if notch_active {
                        -11.0 * (1.0 - 0.25 * cos_az)
                    } else {
                        0.0
                    };

                    let s_concha = HrtfBellTarget::from_bell(concha_hz, 1.4, concha_db, inv_sr);
                    let s_pinna = HrtfBellTarget::from_bell(notch_hz, 2.6, pinna_notch_db, inv_sr);
                    let s_torso = HrtfBellTarget::from_bell(torso_hz, 1.8, torso_db, inv_sr);

                    let mag_sq_200 = s_concha.mag_sq_at_tan(tan_200)
                        * s_pinna.mag_sq_at_tan(tan_200)
                        * s_torso.mag_sq_at_tan(tan_200);
                    let lf_norm =
                        1.0 / fast_sqrt(if mag_sq_200 > 1.0e-6 { mag_sq_200 } else { 1.0 });

                    self.targets[bin][ear] = HrtfEarTarget {
                        stages: [s_concha, s_pinna, s_torso],
                        lf_norm,
                    };
                }
            }
        }
    }

    #[inline(always)]
    pub fn get_bin(&self, hrtf_index: u8) -> &[HrtfEarTarget; 2] {
        &self.targets[(hrtf_index as usize) % HRTF_TOTAL_BINS]
    }
}
