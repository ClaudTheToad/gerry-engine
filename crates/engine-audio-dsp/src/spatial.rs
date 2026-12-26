//! 3D Binaural Spatializer: Hybrid Listener, Pole-Safe Woodworth Spherical-Head ITD (`< 1.5 kHz`),
//! Bounded Broadband ILD + Cranial Head-Shadow Shelf (`> 1.5 kHz`), Elevation Pinna Cues &
//! Top-8 Priority 32-Tap Minimum-Phase MagLS HRIR FIR Bank (`spatial.rs`).

use crate::math::{
    clamp_f32, db_to_linear, fast_asin_nonneg, fast_atan2, fast_cos, fast_exp, fast_log2, fast_sin,
    fast_sqrt,
};
use crate::simd::F32x4;
use crate::svf::DEFAULT_LOG2_CUTOFF_HZ;
use core::f32::consts::TAU;

/// Human average effective head radius `a = 0.0875 m` divided by speed of sound `c = 343.0 m/s`.
const WOODWORTH_HEAD_A_OVER_C: f32 = 0.0875 / 343.0; // 0.000255102 s (max ITD = 0.6558 ms)

/// Distance model constants (meters). `engine-audio-dsp` is the sole authority for distance rolloff.
const REF_DISTANCE_M: f32 = 1.5;
const MAX_DISTANCE_M: f32 = 120.0;

/// Maximum ITD delay in samples (`64.0` covers `0.6558 ms * 96 kHz = 62.96` without clipping).
pub const MAX_ITD_DELAY_SAMPLES: f32 = 64.0;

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
pub fn compute_3d_spatial_targets(
    listener: &ListenerState,
    src_pos: [f32; 3],
    base_gain: f32,
    obstruction: f32,
    occlusion: f32,
    reverb_send: f32,
    sample_rate_hz: f32,
) -> ComputedSpatialTargets {
    let dx = if src_pos[0].is_finite() {
        src_pos[0] - listener.pos[0]
    } else {
        0.0
    };
    let dy = if src_pos[1].is_finite() {
        src_pos[1] - listener.pos[1]
    } else {
        0.0
    };
    let dz = if src_pos[2].is_finite() {
        src_pos[2] - listener.pos[2]
    } else {
        0.0
    };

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

    // Pole-safe interaural lateral sine `sin_lat = x_right / dist` (C^1 continuous directly overhead/underfoot!)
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

    // Physically bounded binaural broadband ILD floor:
    // At ±90°, contralateral broadband gain floors at `0.40` (normalized to constant energy `L^2 + R^2 = 1`),
    // preserving low-frequency head diffraction and Woodworth ITD while cranial head-shadow LPF adds HF ILD!
    let contra_raw = 1.0 - 0.60 * abs_lat;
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
    let (delay_l_samples, delay_r_samples, shadow_mix_l, shadow_mix_r) = if panned_lat < 0.0 {
        // Source on Left -> Left ear arrives at 0 delay; Right (contralateral) ear delayed & head-shadowed
        (0.0, itd_samples, 0.0, 0.72 * abs_lat)
    } else {
        // Source on Right -> Right ear arrives at 0 delay; Left (contralateral) ear delayed & head-shadowed
        (itd_samples, 0.0, 0.72 * abs_lat, 0.0)
    };

    // Physical & Psychoacoustic Obstruction vs Occlusion Separation:
    // 1. Obstruction (0..1): Direct LPF 20.4 kHz -> 801 Hz (-4.67 oct), direct -6 dB, Reverb Send UNCHANGED!
    // 2. Occlusion (0..1): Direct LPF 20.4 kHz -> 351 Hz (-5.86 oct <= 500 Hz), direct -18 dB, Reverb Send -9 dB!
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
    let log2_fc_target = clamp_f32(
        DEFAULT_LOG2_CUTOFF_HZ - total_oct_drop,
        min_log2,
        DEFAULT_LOG2_CUTOFF_HZ,
    );

    let direct_occ_atten = (1.0 - 0.4988 * obs_only) * db_to_linear(-18.0 * occ);
    let rev_occ_atten = db_to_linear(-9.0 * occ); // Obstruction does NOT attenuate reverb!

    let clean_base = clamp_f32(base_gain, 0.0, 2.0);
    let direct_amp = clean_base * dist_gain * direct_occ_atten;
    // Reverb gain intentionally omits `inv_att` so Direct-to-Reverb ratio cues physical distance.
    let reverb_gain = clean_base * clamp_f32(reverb_send, 0.0, 1.0) * far_fade * rev_occ_atten;

    // Quantize elevation (3 bands: 0=Low, 1=Level, 2=High) × 24 azimuth sectors (`0..71`).
    // Near zenith/nadir (`horiz_weight < 0.15`), snap azimuth to symmetric center sector 0 to prevent pole chatter.
    let elev_bin: u8 = if sin_elev < -0.35 {
        0
    } else if sin_elev > 0.35 {
        2
    } else {
        1
    };
    let az_sector = if horiz_weight < 0.15 {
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

/// 3-Elevation × 24-Azimuth (`72` directions) × Stereo × 32-Tap (`8 × F32x4`) Time-Indexed
/// Minimum-Phase MagLS HRIR Kernel Bank used in series with Woodworth ITD for the Top-8 3D voices.
pub const HRTF_ELEVATION_BINS: usize = 3;
pub const HRTF_AZIMUTH_BINS: usize = 24;
pub const HRTF_TOTAL_BINS: usize = HRTF_ELEVATION_BINS * HRTF_AZIMUTH_BINS; // 72
pub const HRTF_TAPS: usize = 32;
pub const HRTF_VEC4_BLOCKS: usize = HRTF_TAPS / 4; // 8 SIMD F32x4 blocks

#[repr(C, align(64))]
pub struct MagLsHrtfBank {
    /// `[elev*24 + sector][ear (0=L, 1=R)][vec4_block (0..8)][lane (0..4)]` stored time-reversed
    /// for direct SIMD dot-product against oldest->newest delayed ear history.
    pub kernels_rev: [[[[f32; 4]; HRTF_VEC4_BLOCKS]; 2]; HRTF_TOTAL_BINS],
}

impl MagLsHrtfBank {
    #[inline]
    pub const fn zeroed() -> Self {
        Self {
            kernels_rev: [[[[0.0; 4]; HRTF_VEC4_BLOCKS]; 2]; HRTF_TOTAL_BINS],
        }
    }

    /// Synthesizes sample-rate-invariant minimum-phase 32-tap binaural HRIRs combining:
    /// - Ipsilateral/frontal concha resonance (`~3.2 kHz`)
    /// - Elevation-dependent pinna spectral notch (`6.2 kHz` low -> `7.8 kHz` level -> `9.6 kHz` high)
    /// - Subtle torso reflection (`~1.8 kHz`) for below-horizon sources
    /// - Strict Rouché minimum-phase stability bound (`sum_{k>=1} |taps[k]| <= 0.72 < taps[0] = 1.0`)
    /// - Passband RMS energy normalization (`||h||_2 == 1.0`)
    pub fn init(&mut self, sample_rate_hz: f32) {
        let sr = clamp_f32(sample_rate_hz, 22_050.0, 96_000.0);
        let inv_sr = 1.0 / sr;
        let max_pinna_hz = 0.42 * sr;

        // Elevation parameters: (sin_elev, pinna_notch_hz, concha_high_boost, torso_low_cue)
        let elev_specs: [(f32, f32, f32, f32); HRTF_ELEVATION_BINS] = [
            (-0.707, 6_200.0, -0.04, 0.07), // Low (-45 deg): lower pinna notch + torso reflection
            (0.0, 7_800.0, 0.0, 0.0),       // Level (0 deg): canonical horizontal plane
            (0.707, 9_600.0, 0.08, 0.0), // High (+45 deg): elevated pinna notch + high brightness
        ];

        // Time-constant matching 0.22/sample @ 48 kHz (`tau = 94.7 us`), strictly sample-rate invariant
        let decay_rate_hz = 10_560.0f32;

        for (e_idx, &(sin_el, notch_hz_raw, high_boost, torso_amp)) in elev_specs.iter().enumerate()
        {
            let cos_el = fast_sqrt(clamp_f32(1.0 - sin_el * sin_el, 0.0, 1.0));
            let notch_hz = clamp_f32(notch_hz_raw, 2_500.0, max_pinna_hz);
            let concha_hz = clamp_f32(3_200.0 + 400.0 * sin_el, 2_000.0, max_pinna_hz);
            let torso_hz = clamp_f32(1_800.0, 800.0, max_pinna_hz);

            for sec in 0..HRTF_AZIMUTH_BINS {
                let az = (sec as f32) * (TAU / (HRTF_AZIMUTH_BINS as f32));
                let sin_az = fast_sin(az) * cos_el; // Lateral component scaled by cos(elevation)
                let cos_az = fast_cos(az) * cos_el;
                let bin = e_idx * HRTF_AZIMUTH_BINS + sec;

                for ear in 0..2 {
                    let ear_sign = if ear == 0 { -1.0 } else { 1.0 };
                    let ipsi = sin_az * ear_sign;

                    let mut taps = [0.0f32; HRTF_TAPS];
                    taps[0] = 1.0;

                    let presence_amp = 0.14 * ipsi + 0.05 * cos_az + high_boost;
                    let pinna_notch_amp = -0.09 * (1.0 - 0.45 * cos_az);

                    let mut tail_l1 = 0.0f32;
                    for (k, tap) in taps.iter_mut().enumerate().skip(1) {
                        let t = (k as f32) * inv_sr;
                        let win = fast_exp(-t * decay_rate_hz);
                        let res1 = presence_amp * fast_sin(TAU * concha_hz * t) * win;
                        let res2 = pinna_notch_amp * fast_cos(TAU * notch_hz * t) * win;
                        let res3 = torso_amp * fast_sin(TAU * torso_hz * t) * win;
                        let v = res1 + res2 + res3;
                        *tap = v;
                        tail_l1 += v.abs();
                    }

                    // Guarantee minimum-phase zero locations inside unit circle via Rouché's theorem
                    if tail_l1 > 0.72 {
                        let scale = 0.72 / tail_l1;
                        for tap in taps.iter_mut().skip(1) {
                            *tap *= scale;
                        }
                    }

                    // Energy normalize (`||h||_2 == 1.0`) so bin/elevation transitions preserve loudness
                    let mut energy = 0.0f32;
                    for &v in &taps {
                        energy += v * v;
                    }
                    let inv_rms = 1.0 / fast_sqrt(if energy > 1.0e-6 { energy } else { 1.0 });

                    // Store reversed (`h[31 - m]`) so oldest->newest history dot-product evaluates
                    // `sum_{k=0..31} h[k] * x[n - delay - k]` via 8 F32x4 FMAs.
                    for m in 0..HRTF_TAPS {
                        let rev_tap = taps[HRTF_TAPS - 1 - m] * inv_rms;
                        self.kernels_rev[bin][ear][m >> 2][m & 3] = rev_tap;
                    }
                }
            }
        }
    }

    /// Convolves a 32-sample oldest->newest ITD-delayed history buffer against `hrtf_index`
    /// for a single ear (`ear = 0` Left, `ear = 1` Right) using `8 × F32x4` SIMD MACs.
    #[inline(always)]
    pub fn convolve_ear(
        &self,
        hrtf_index: u8,
        ear: usize,
        hist_oldest_to_newest: &[[f32; 4]; HRTF_VEC4_BLOCKS],
    ) -> f32 {
        let idx = (hrtf_index as usize) % HRTF_TOTAL_BINS;
        let k = &self.kernels_rev[idx][ear & 1];

        let mut acc = F32x4::splat(0.0);
        let mut b = 0usize;
        while b < HRTF_VEC4_BLOCKS {
            let x = F32x4::load_array(&hist_oldest_to_newest[b]);
            acc = acc.add(x.mul(F32x4::load_array(&k[b])));
            b += 1;
        }
        acc.horizontal_sum()
    }
}
