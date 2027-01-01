//! 4-Wide `F32x4` SIMD Abstraction (`wasm32` `simd128` + Portable Host Mirror) & Subnormal/Non-Finite Sanitizer.
//!
//! Critical Wasm SIMD Optimizations:
//! 1. Uses `f32x4_pmin` / `f32x4_pmax` (1-cycle `minps`/`maxps`) instead of `f32x4_min`/`f32x4_max`
//!    (which emit 7-10 instructions on x86 to emulate IEEE-754 NaN / `-0.0` propagation).
//! 2. Implements branchless `sanitize`:
//!    `v128_and(x, v128_and(f32x4_ge(|x|, 1e-15), f32x4_le(|x|, 1e6)))`
//!    which flushes subnormal precursors (`|x| < 1e-15`), `NaN`s, AND `±Inf` / runaway spikes (`|x| > 1e6`)
//!    to `+0.0f32` across 4 SIMD lanes simultaneously.

/// Lower threshold (`-300 dBFS`) flushed every 16 samples. Since `|z_p|_min^16 = 0.4142^16 = 7.46e-7`,
/// states `>= 1e-15` can decay at most to `7.46e-22 >> 1.175e-38` (IEEE-754 `f32` subnormal threshold).
pub const SUBNORMAL_FLUSH_THRESHOLD: f32 = 1.0e-15;

/// Upper finite bound (`+120 dBFS`): rejects `±Inf` and corrupted runaway floats before they can
/// poison SVF integrators, mix buses, or brickwall limiter envelopes.
pub const SANITIZE_UPPER_BOUND: f32 = 1.0e6;

#[inline(always)]
pub fn sanitize_scalar(x: f32) -> f32 {
    let ax = if x < 0.0 { -x } else { x };
    // Ordered comparisons: evaluate false for `NaN`, subnormals `< 1e-15`, and `±Inf` / `> 1e6`.
    if (SUBNORMAL_FLUSH_THRESHOLD..=SANITIZE_UPPER_BOUND).contains(&ax) {
        x
    } else {
        0.0
    }
}

#[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
mod imp {
    use super::{SANITIZE_UPPER_BOUND, SUBNORMAL_FLUSH_THRESHOLD};
    use core::arch::wasm32::*;

    #[repr(transparent)]
    #[derive(Copy, Clone)]
    pub struct F32x4(pub v128);

    #[allow(clippy::should_implement_trait)]
    impl F32x4 {
        #[inline(always)]
        pub fn splat(v: f32) -> Self {
            Self(f32x4_splat(v))
        }

        #[inline(always)]
        pub fn new(a: f32, b: f32, c: f32, d: f32) -> Self {
            Self(f32x4(a, b, c, d))
        }

        #[inline(always)]
        pub fn load_array(arr: &[f32; 4]) -> Self {
            // SAFETY: `v128_load` handles unaligned 16-byte loads on wasm32 (`align=1` load instruction)
            // across the full `[f32; 4]` (16 bytes) lifetime-valid slice.
            unsafe { Self(v128_load(arr.as_ptr() as *const v128)) }
        }

        #[inline(always)]
        pub fn store_array(self, out: &mut [f32; 4]) {
            // SAFETY: `v128_store` handles unaligned 16-byte stores to an exclusive `&mut [f32; 4]`.
            unsafe {
                v128_store(out.as_mut_ptr() as *mut v128, self.0);
            }
        }

        #[inline(always)]
        pub fn to_array(self) -> [f32; 4] {
            let mut out = [0.0f32; 4];
            self.store_array(&mut out);
            out
        }

        #[inline(always)]
        pub fn add(self, rhs: Self) -> Self {
            Self(f32x4_add(self.0, rhs.0))
        }

        #[inline(always)]
        pub fn sub(self, rhs: Self) -> Self {
            Self(f32x4_sub(self.0, rhs.0))
        }

        #[inline(always)]
        pub fn mul(self, rhs: Self) -> Self {
            Self(f32x4_mul(self.0, rhs.0))
        }

        #[inline(always)]
        pub fn div(self, rhs: Self) -> Self {
            Self(f32x4_div(self.0, rhs.0))
        }

        #[inline(always)]
        pub fn abs(self) -> Self {
            Self(f32x4_abs(self.0))
        }

        #[inline(always)]
        pub fn pmin(self, rhs: Self) -> Self {
            Self(f32x4_pmin(self.0, rhs.0))
        }

        #[inline(always)]
        pub fn pmax(self, rhs: Self) -> Self {
            Self(f32x4_pmax(self.0, rhs.0))
        }

        #[inline(always)]
        pub fn clamp(self, lo: Self, hi: Self) -> Self {
            // Order matters for `pmax(lo, x)`: `f32x4_pmax(a, b)` returns `a < b ? b : a`.
            // If `self` is NaN, `lo < NaN` is false -> returns `lo` (NaN-sanitizing clamp!).
            let a = lo.pmax(self);
            hi.pmin(a)
        }

        /// Branchless subnormal precursor (`< 1e-15`) + `NaN` + `±Inf` (`> 1e6`) flush across 4 SIMD lanes.
        #[inline(always)]
        pub fn sanitize(self) -> Self {
            let abs = f32x4_abs(self.0);
            let ge_min = f32x4_ge(abs, f32x4_splat(SUBNORMAL_FLUSH_THRESHOLD));
            let le_max = f32x4_le(abs, f32x4_splat(SANITIZE_UPPER_BOUND));
            Self(v128_and(self.0, v128_and(ge_min, le_max)))
        }

        #[inline(always)]
        pub fn horizontal_sum(self) -> f32 {
            f32x4_extract_lane::<0>(self.0)
                + f32x4_extract_lane::<1>(self.0)
                + f32x4_extract_lane::<2>(self.0)
                + f32x4_extract_lane::<3>(self.0)
        }
    }
}

#[cfg(not(all(target_arch = "wasm32", target_feature = "simd128")))]
mod imp {
    use super::{SANITIZE_UPPER_BOUND, SUBNORMAL_FLUSH_THRESHOLD};

    #[repr(C, align(16))]
    #[derive(Copy, Clone, Debug)]
    pub struct F32x4(pub [f32; 4]);

    #[allow(clippy::should_implement_trait)]
    impl F32x4 {
        #[inline(always)]
        pub const fn splat(v: f32) -> Self {
            Self([v, v, v, v])
        }

        #[inline(always)]
        pub const fn new(a: f32, b: f32, c: f32, d: f32) -> Self {
            Self([a, b, c, d])
        }

        #[inline(always)]
        pub const fn load_array(arr: &[f32; 4]) -> Self {
            Self(*arr)
        }

        #[inline(always)]
        pub fn store_array(self, out: &mut [f32; 4]) {
            *out = self.0;
        }

        #[inline(always)]
        pub const fn to_array(self) -> [f32; 4] {
            self.0
        }

        #[inline(always)]
        pub fn add(self, rhs: Self) -> Self {
            Self([
                self.0[0] + rhs.0[0],
                self.0[1] + rhs.0[1],
                self.0[2] + rhs.0[2],
                self.0[3] + rhs.0[3],
            ])
        }

        #[inline(always)]
        pub fn sub(self, rhs: Self) -> Self {
            Self([
                self.0[0] - rhs.0[0],
                self.0[1] - rhs.0[1],
                self.0[2] - rhs.0[2],
                self.0[3] - rhs.0[3],
            ])
        }

        #[inline(always)]
        pub fn mul(self, rhs: Self) -> Self {
            Self([
                self.0[0] * rhs.0[0],
                self.0[1] * rhs.0[1],
                self.0[2] * rhs.0[2],
                self.0[3] * rhs.0[3],
            ])
        }

        #[inline(always)]
        pub fn div(self, rhs: Self) -> Self {
            Self([
                self.0[0] / rhs.0[0],
                self.0[1] / rhs.0[1],
                self.0[2] / rhs.0[2],
                self.0[3] / rhs.0[3],
            ])
        }

        #[inline(always)]
        pub fn abs(self) -> Self {
            Self([
                self.0[0].abs(),
                self.0[1].abs(),
                self.0[2].abs(),
                self.0[3].abs(),
            ])
        }

        #[inline(always)]
        pub fn pmin(self, rhs: Self) -> Self {
            Self([
                if rhs.0[0] < self.0[0] {
                    rhs.0[0]
                } else {
                    self.0[0]
                },
                if rhs.0[1] < self.0[1] {
                    rhs.0[1]
                } else {
                    self.0[1]
                },
                if rhs.0[2] < self.0[2] {
                    rhs.0[2]
                } else {
                    self.0[2]
                },
                if rhs.0[3] < self.0[3] {
                    rhs.0[3]
                } else {
                    self.0[3]
                },
            ])
        }

        #[inline(always)]
        pub fn pmax(self, rhs: Self) -> Self {
            Self([
                if self.0[0] < rhs.0[0] {
                    rhs.0[0]
                } else {
                    self.0[0]
                },
                if self.0[1] < rhs.0[1] {
                    rhs.0[1]
                } else {
                    self.0[1]
                },
                if self.0[2] < rhs.0[2] {
                    rhs.0[2]
                } else {
                    self.0[2]
                },
                if self.0[3] < rhs.0[3] {
                    rhs.0[3]
                } else {
                    self.0[3]
                },
            ])
        }

        #[inline(always)]
        pub fn clamp(self, lo: Self, hi: Self) -> Self {
            let a = lo.pmax(self);
            hi.pmin(a)
        }

        #[inline(always)]
        pub fn sanitize(self) -> Self {
            let mut out = [0.0f32; 4];
            let mut i = 0;
            while i < 4 {
                let v = self.0[i];
                let av = if v < 0.0 { -v } else { v };
                out[i] = if (SUBNORMAL_FLUSH_THRESHOLD..=SANITIZE_UPPER_BOUND).contains(&av) {
                    v
                } else {
                    0.0
                };
                i += 1;
            }
            Self(out)
        }

        #[inline(always)]
        pub fn horizontal_sum(self) -> f32 {
            self.0[0] + self.0[1] + self.0[2] + self.0[3]
        }
    }
}

pub use imp::F32x4;
