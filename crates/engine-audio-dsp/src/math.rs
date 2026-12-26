//! `#![no_std]` Deterministic Fast DSP Math, Minimax Transcendentals & PRNG (`math.rs`).
//!
//! Avoids all `std` / `libm` imports so `engine_audio_dsp.wasm` instantiates with `{}` zero imports.

use core::f32::consts::{FRAC_PI_2, FRAC_PI_4, LN_2, LOG2_E, PI, TAU};

/// Hardware square-root on `wasm32` (`f32.sqrt` / `f32x4.sqrt`) and host `x86_64`/`aarch64`.
#[inline(always)]
pub fn fast_sqrt(x: f32) -> f32 {
    let clamped = if x > 0.0 { x } else { 0.0 };
    #[cfg(target_arch = "wasm32")]
    {
        #[cfg(target_feature = "simd128")]
        {
            use core::arch::wasm32::{f32x4_extract_lane, f32x4_splat, f32x4_sqrt};
            f32x4_extract_lane::<0>(f32x4_sqrt(f32x4_splat(clamped)))
        }
        #[cfg(not(target_feature = "simd128"))]
        {
            newton_sqrt(clamped)
        }
    }
    #[cfg(not(target_arch = "wasm32"))]
    {
        clamped.sqrt()
    }
}

#[cfg(all(target_arch = "wasm32", not(target_feature = "simd128")))]
#[inline(always)]
fn newton_sqrt(x: f32) -> f32 {
    if x <= 0.0 {
        return 0.0;
    }
    if !x.is_finite() {
        return f32::INFINITY;
    }
    let i = 0x5f37_59df_u32.wrapping_sub(x.to_bits() >> 1);
    let mut y = f32::from_bits(i);
    y = y * (1.5 - 0.5 * x * y * y);
    y = y * (1.5 - 0.5 * x * y * y);
    x * y
}

#[inline(always)]
pub fn clamp_f32(x: f32, lo: f32, hi: f32) -> f32 {
    // NaN-safe: if x is NaN, `x > lo` is false -> returns `lo`.
    let a = if x > lo { x } else { lo };
    if a < hi {
        a
    } else {
        hi
    }
}

/// Fast IEEE-754 bit-extracted `log2(x)` for positive finite `x > 0` (`< 0.009` octave max error;
/// endpoint-exact at powers of two, max `-0.0088` oct at mantissa `1.5`).
#[inline(always)]
pub fn fast_log2(x: f32) -> f32 {
    let safe_x = if x > 1.0e-12 { x } else { 1.0e-12 };
    let bits = safe_x.to_bits();
    let exp = ((bits >> 23) & 0xFF) as i32 - 127;
    // Normalize mantissa m in [1.0, 2.0)
    let m = f32::from_bits((bits & 0x007F_FFFF) | 0x3F80_0000);
    // Minimax cubic fit of log2(m) on [1, 2]:
    let t = m - 1.0;
    let frac = t * (1.442_544_9 - t * (0.718_145_2 - t * 0.275_600_3));
    (exp as f32) + frac
}

/// Fast `2^x` for `x in [-120.0, 120.0]` (`< 0.06%` max relative error across audio frequency octaves;
/// endpoint-exact at integers, max `+0.053%` at `f = 0.5`).
#[inline(always)]
pub fn fast_exp2(x: f32) -> f32 {
    let cx = clamp_f32(x, -120.0, 120.0);
    let xi = if cx >= 0.0 {
        cx as i32
    } else {
        let trunc = cx as i32;
        if (trunc as f32) > cx {
            trunc - 1
        } else {
            trunc
        }
    };
    let f = cx - (xi as f32); // f in [0.0, 1.0)
                              // Minimax degree-3 polynomial for 2^f on [0, 1] (endpoint exact: 1 + LN_2 + c2 + c3 == 2.0):
    let poly = 1.0 + f * (LN_2 + f * (0.240_226_5 + f * 0.066_626_3));
    let exp_bits = ((xi + 127) as u32) << 23;
    poly * f32::from_bits(exp_bits)
}

/// Fast `exp(x)` via `exp2(x * LOG2_E)`.
#[inline(always)]
pub fn fast_exp(x: f32) -> f32 {
    fast_exp2(x * LOG2_E)
}

/// Padé / rational minimax approximation of `tan(pi * norm_freq)` for `norm_freq = fc / fs in [0.0001, 0.485]`.
/// Uses half-angle reduction (`u = pi * norm_freq / 2 < pi / 4`) so the response stays strictly
/// monotonic and accurate (`< 0.4%` max relative error up to `0.485 * fs`, `< 0.02%` below `0.25 * fs`).
#[inline(always)]
pub fn fast_tan_pi(norm_freq: f32) -> f32 {
    let w = clamp_f32(norm_freq, 0.000_1, 0.485);
    let theta = PI * w;
    // Half-angle reduction u = theta * 0.5 in (0, 0.7618 rad < pi/4):
    // tan(theta) = 2 * tan(u) / (1 - tan^2(u)).
    let u = theta * 0.5;
    let u2 = u * u;
    // Padé [3/2] for tan(u) on [0, 0.77]: tan(u) ≈ u * (15 - u^2) / (15 - 6*u^2)
    let tan_u = u * (15.0 - u2) / (15.0 - 6.0 * u2);
    let denom = 1.0 - tan_u * tan_u;
    (2.0 * tan_u) / (if denom > 1.0e-5 { denom } else { 1.0e-5 })
}

/// Fast `sin(x)` for arbitrary `x` in radians (`< 0.0005` absolute error).
/// Uses exact `f64` range reduction on extreme arguments (`|x| > 1e7`) so `as i32` never saturates.
#[inline(always)]
pub fn fast_sin(x: f32) -> f32 {
    if !x.is_finite() {
        return 0.0;
    }
    let a = if x.abs() > 1.0e7 {
        const TAU_F64: f64 = core::f64::consts::TAU;
        let xf = x as f64;
        let q = xf / TAU_F64;
        let k = if q >= 0.0 {
            (q + 0.5) as i64
        } else {
            (q - 0.5) as i64
        };
        (xf - (k as f64) * TAU_F64) as f32
    } else {
        let inv_tau = 1.0 / TAU;
        let q = x * inv_tau;
        let k = if q >= 0.0 {
            (q + 0.5) as i32
        } else {
            (q - 0.5) as i32
        };
        x - (k as f32) * TAU
    };
    let u = if a > FRAC_PI_2 {
        PI - a
    } else if a < -FRAC_PI_2 {
        -PI - a
    } else {
        a
    };
    let u2 = u * u;
    u * (1.0 - u2 * (0.166_666_67 - u2 * (0.008_333_334 - u2 * 0.000_198_412_7)))
}

#[inline(always)]
pub fn fast_cos(x: f32) -> f32 {
    fast_sin(x + FRAC_PI_2)
}

/// Fast `atan2(y, x)` in `[-PI, PI]` (`< 0.004 rad` max error, zero branches on inner polynomial).
#[inline(always)]
pub fn fast_atan2(y: f32, x: f32) -> f32 {
    let ax = if x < 0.0 { -x } else { x };
    let ay = if y < 0.0 { -y } else { y };
    let max_v = if ax > ay { ax } else { ay };
    if max_v < 1.0e-12 {
        return 0.0;
    }
    let min_v = if ax < ay { ax } else { ay };
    let z = min_v / max_v;
    // Minimax rational approximation on [0, 1]: atan(z) ≈ z * (pi/4 + 0.273 * (1 - z))
    let mut r = z * (FRAC_PI_4 + 0.273 * (1.0 - z));
    if ay > ax {
        r = FRAC_PI_2 - r;
    }
    if x < 0.0 {
        r = PI - r;
    }
    if y < 0.0 {
        -r
    } else {
        r
    }
}

/// Abramowitz & Stegun 4.4.45 approximation of `arcsin(x)` for `x in [0.0, 1.0]` (`< 7e-5` rad error).
/// Used for Woodworth-Schlosberg spherical-head ITD `tau = (a/c) * (|sin(theta)| + arcsin(|sin(theta)|))`.
#[inline(always)]
pub fn fast_asin_nonneg(x: f32) -> f32 {
    let s = clamp_f32(x, 0.0, 1.0);
    let root = fast_sqrt(1.0 - s);
    let poly = 1.570_728_8 + s * (-0.212_114_4 + s * (0.074_261_0 - s * 0.018_729_3));
    let res = FRAC_PI_2 - root * poly;
    if res > 0.0 {
        res
    } else {
        0.0
    }
}

/// Converts dB to linear amplitude (`10^(db / 20) = 2^(db * log2(10) / 20)`).
#[inline(always)]
pub fn db_to_linear(db: f32) -> f32 {
    // log2(10) / 20 = 3.321928095 / 20 = 0.1660964047
    fast_exp2(db * 0.166_096_4)
}

/// Converts linear amplitude to dB (`20 * log10(x) = (20 / log2(10)) * log2(x)`).
#[inline(always)]
pub fn linear_to_db(lin: f32) -> f32 {
    // 20 / log2(10) = 6.020599913
    6.020_6 * fast_log2(lin)
}

/// Returns the smallest prime integer `>= n` (used once at `dsp_init` to ensure strictly
/// pairwise-coprime FDN delay lengths across 22.05 / 44.1 / 48 / 96 kHz sample rates).
pub fn next_prime(n: usize) -> usize {
    if n <= 2 {
        return 2;
    }
    let mut cand = if (n & 1) == 0 { n + 1 } else { n };
    loop {
        if is_prime(cand) {
            return cand;
        }
        cand += 2;
    }
}

#[inline]
fn is_prime(n: usize) -> bool {
    if n < 2 {
        return false;
    }
    if n == 2 || n == 3 {
        return true;
    }
    if n.is_multiple_of(2) || n.is_multiple_of(3) {
        return false;
    }
    let mut d = 5usize;
    while d * d <= n {
        if n.is_multiple_of(d) || n.is_multiple_of(d + 2) {
            return false;
        }
        d += 6;
    }
    true
}

/// Deterministic zero-alloc XorShift32 PRNG for procedural Ciné-Réel SFX bank generation.
pub struct XorShift32 {
    state: u32,
}

impl XorShift32 {
    #[inline]
    pub const fn new(seed: u32) -> Self {
        Self {
            state: if seed == 0 { 0x9E37_79B9 } else { seed },
        }
    }

    #[inline(always)]
    pub fn next_u32(&mut self) -> u32 {
        let mut x = self.state;
        x ^= x << 13;
        x ^= x >> 17;
        x ^= x << 5;
        self.state = x;
        x
    }

    /// Uniform bipolar white noise in `[-1.0, 1.0]`.
    #[inline(always)]
    pub fn next_bipolar(&mut self) -> f32 {
        let u = (self.next_u32() >> 8) as f32 * (1.0 / 16_777_215.0);
        u * 2.0 - 1.0
    }
}
