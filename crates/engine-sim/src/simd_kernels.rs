//! Hardware 4-Wide SIMD (`simd128` / `relaxed-simd` / `x86_64` SSE2) Simulation & Culling Kernels.
//!
//! Strict Determinism Boundary:
//! - **Deterministic Simulation (`step_tier_b_entities_simd`)**: Uses ONLY strict IEEE-754
//!   `simd128` / SSE2 operations (`add`, `sub`, `mul`, `div`, `sqrt`) — NEVER `relaxed-simd`!
//! - **Ephemeral Presentation (`cull_and_compact_visible_instances`)**: Function-scoped
//!   `#[target_feature(enable = "relaxed-simd")]` emits `f32x4_relaxed_madd` ONLY inside
//!   culling/interpolation when built with `--features relaxed-simd` on `wasm32`, guaranteeing
//!   zero `relaxed_*` opcodes leak into Rapier3D, Parry3D, or Tier-B physics.

use crate::aosoa::{
    AoSoAWorld, KinematicsTransformChunk4, SpatialBoundsChunk4, WORLD_COHORT_BUCKETS,
    WORLD_MAX_CHUNKS4,
};
use crate::arena::FrameBumpArena;
use engine_abi::{
    RenderBucketDescriptor, RenderInstanceRecord, RENDER_MAX_BUCKETS, RENDER_MAX_INSTANCES,
};
use glam::{Mat4, Quat, Vec2, Vec3};

/// Canonical perspective projection limits shared between C-ABI validation and frustum extraction.
pub const MIN_CAMERA_FOV_Y_RAD: f32 = 0.1;
pub const MAX_CAMERA_FOV_Y_RAD: f32 = 3.0;
pub const MIN_CAMERA_ASPECT: f32 = 0.1;
pub const MAX_CAMERA_ASPECT: f32 = 16.0;
pub const MIN_CAMERA_NEAR: f32 = 0.05;
pub const MIN_CAMERA_FAR_SPAN: f32 = 10.0;

/// 6 normalized inward-pointing Gribb-Hartmann frustum planes (`nx*x + ny*y + nz*z + d >= 0`).
#[repr(C, align(16))]
#[derive(Copy, Clone, Debug)]
pub struct FrustumPlanes {
    /// `[nx, ny, nz, d]` for Left, Right, Bottom, Top, Near, Far.
    pub planes: [[f32; 4]; 6],
}

impl FrustumPlanes {
    /// Extracts 6 normalized inward-facing frustum planes from camera pose & projection
    /// using the Gribb-Hartmann method (Ref: Christer Ericson, *Real-Time Collision Detection*;
    /// Eric Lengyel, *FGED Vol. 2: Rendering*, §6.3.2 Infinite Projection Matrices).
    /// Supports both finite `far` and infinite far (`far == f32::INFINITY`, reversed-Z equivalent),
    /// and safely returns an all-culling frustum if any input is `NaN` or invalid.
    /// Optionally expands planes by `shadow_pad_meters` so nearby off-screen CSM shadow casters
    /// remain in the compacted draw buckets.
    pub fn from_camera(
        cam_pos: Vec3,
        cam_rot: Quat,
        fov_y_rad: f32,
        aspect: f32,
        near: f32,
        far: f32,
        shadow_pad_meters: f32,
    ) -> Self {
        if !cam_pos.is_finite()
            || !cam_rot.is_finite()
            || !fov_y_rad.is_finite()
            || !aspect.is_finite()
            || !near.is_finite()
            || far.is_nan()
            || (far.is_infinite() && far.is_sign_negative())
            || !shadow_pad_meters.is_finite()
        {
            return Self {
                planes: [[0.0, 0.0, 0.0, f32::NAN]; 6],
            };
        }

        // Guard against zero or unnormalized rotations (avoids `glam_assert!` panic
        // and singular matrix inversion). Compute exact orthonormal rigid inverse directly
        // per Eric Lengyel, *FGED Vol. 1: Mathematics* (`[R | t]^-1 = [R^T | -R^T t]`).
        let q_len_sq = cam_rot.length_squared();
        if !q_len_sq.is_finite() || q_len_sq < 1.0e-12 {
            return Self {
                planes: [[0.0, 0.0, 0.0, f32::NAN]; 6],
            };
        }
        let rot_norm = cam_rot * (1.0 / q_len_sq.sqrt());
        let inv_rot = rot_norm.conjugate();
        let view = Mat4::from_rotation_translation(inv_rot, -(inv_rot * cam_pos));
        let pad = shadow_pad_meters.max(0.0);
        let fov_s = fov_y_rad.clamp(MIN_CAMERA_FOV_Y_RAD, MAX_CAMERA_FOV_Y_RAD);
        let aspect_s = aspect.clamp(MIN_CAMERA_ASPECT, MAX_CAMERA_ASPECT);
        let near_s = near.max(MIN_CAMERA_NEAR);
        let sc = Vec2::from_angle(0.5 * fov_s);
        let tan_half = (sc.y / sc.x.max(1.0e-6)).max(1.0e-4);
        let f = 1.0 / tan_half;
        // Exact RH [0, 1] projection limit as `far -> +inf`: `k = -1.0`, `near * k = -near_s`,
        // yielding Near plane `z_eye <= -near_s` and Far plane `0*p + near_s >= 0` (always pass).
        let is_inf_far = far.is_infinite();
        let k = if is_inf_far {
            -1.0
        } else {
            let far_s = far.max(near_s + MIN_CAMERA_FAR_SPAN);
            far_s / (near_s - far_s)
        };
        let proj = Mat4::from_cols_array(&[
            f / aspect_s,
            0.0,
            0.0,
            0.0,
            0.0,
            f,
            0.0,
            0.0,
            0.0,
            0.0,
            k,
            -1.0,
            0.0,
            0.0,
            near_s * k,
            0.0,
        ]);
        let vp = proj * view;
        // Rows of `vp` (glam `Mat4` is column-major)
        let r0 = vp.row(0);
        let r1 = vp.row(1);
        let r2 = vp.row(2);
        let r3 = vp.row(3);

        let raw = [
            r3 + r0, // Left
            r3 - r0, // Right
            r3 + r1, // Bottom
            r3 - r1, // Top
            r2,      // Near (WebGPU [0, 1] RH depth: z_clip >= 0)
            r3 - r2, // Far  (z_clip <= w_clip; degenerates to `+near_s >= 0` when far == +inf)
        ];

        let mut planes = [[0.0f32; 4]; 6];
        for (i, p) in raw.iter().enumerate() {
            if i == 5 && is_inf_far {
                // Short-circuit exact infinite far plane `[0, 0, 0, +near_s]` directly to avoid
                // `(-v[3][2]) - (-v[3][2] - near_s)` float cancellation at large camera coordinates.
                planes[5] = [0.0, 0.0, 0.0, near_s];
                continue;
            }
            let len = Vec3::new(p.x, p.y, p.z).length();
            let inv = if len > 1.0e-8 { 1.0 / len } else { 1.0 };
            // Adding `pad` shifts plane outward to retain near-frustum shadow casters.
            planes[i] = [p.x * inv, p.y * inv, p.z * inv, p.w * inv + pad];
        }
        Self { planes }
    }
}

/// Compact 4-byte arena entry recording a surviving `Chunk4` from Pass 1 hot frustum culling.
#[repr(C)]
#[derive(Copy, Clone)]
struct VisibleChunkEntry {
    chunk_idx: u16,
    vis_mask: u8,
    _pad: u8,
}

const _: () = assert!(WORLD_MAX_CHUNKS4 <= u16::MAX as usize);

/// Branchless 16-entry aligned lookup table expanding a 4-bit active lane mask (`0..=15`)
/// into a 128-bit SIMD lane blend mask in 1 load (`0` branches).
#[repr(C, align(16))]
struct LaneMaskLut([[u32; 4]; 16]);

const M0: u32 = 0;
const M1: u32 = u32::MAX;
static LANE_MASK4_LUT: LaneMaskLut = LaneMaskLut([
    [M0, M0, M0, M0],
    [M1, M0, M0, M0],
    [M0, M1, M0, M0],
    [M1, M1, M0, M0],
    [M0, M0, M1, M0],
    [M1, M0, M1, M0],
    [M0, M1, M1, M0],
    [M1, M1, M1, M0],
    [M0, M0, M0, M1],
    [M1, M0, M0, M1],
    [M0, M1, M0, M1],
    [M1, M1, M0, M1],
    [M0, M0, M1, M1],
    [M1, M0, M1, M1],
    [M0, M1, M1, M1],
    [M1, M1, M1, M1],
]);

// ============================================================================
// Low-level 4-wide SIMD Vector Abstraction (`f32x4`)
// ============================================================================

#[cfg(target_arch = "wasm32")]
mod simd4 {
    use super::LANE_MASK4_LUT;
    use core::arch::wasm32::*;
    pub type F32x4 = v128;

    #[inline(always)]
    pub fn load(arr: &[f32; 4]) -> F32x4 {
        unsafe { v128_load(arr.as_ptr() as *const v128) }
    }

    #[inline(always)]
    pub fn store(arr: &mut [f32; 4], v: F32x4) {
        unsafe { v128_store(arr.as_mut_ptr() as *mut v128, v) }
    }

    #[inline(always)]
    pub fn splat(x: f32) -> F32x4 {
        f32x4_splat(x)
    }

    #[inline(always)]
    pub fn add(a: F32x4, b: F32x4) -> F32x4 {
        f32x4_add(a, b)
    }

    #[inline(always)]
    pub fn sub(a: F32x4, b: F32x4) -> F32x4 {
        f32x4_sub(a, b)
    }

    #[inline(always)]
    pub fn mul(a: F32x4, b: F32x4) -> F32x4 {
        f32x4_mul(a, b)
    }

    #[inline(always)]
    pub fn neg(a: F32x4) -> F32x4 {
        f32x4_neg(a)
    }

    #[inline(always)]
    pub fn abs(a: F32x4) -> F32x4 {
        f32x4_abs(a)
    }

    /// Presentation-only FMA (`a * b + c`): uses function-scoped `f32x4_relaxed_madd` when
    /// compiled with `--features relaxed-simd` (without global `-Ctarget-feature=+relaxed-simd`),
    /// or strict IEEE-754 `f32x4_add(f32x4_mul(a, b), c)` on baseline `simd128`.
    #[cfg(feature = "relaxed-simd")]
    #[target_feature(enable = "relaxed-simd")]
    #[inline]
    pub unsafe fn madd_presentation(a: F32x4, b: F32x4, c: F32x4) -> F32x4 {
        f32x4_relaxed_madd(a, b, c)
    }

    #[cfg(not(feature = "relaxed-simd"))]
    #[inline(always)]
    pub unsafe fn madd_presentation(a: F32x4, b: F32x4, c: F32x4) -> F32x4 {
        f32x4_add(f32x4_mul(a, b), c)
    }

    /// Expands a 4-bit active lane bitmask (`0b0000..=0b1111`) into a 4-lane SIMD blend mask
    /// via a single branchless LUT load.
    #[inline(always)]
    pub fn lane_mask4(mask: u8) -> F32x4 {
        // SAFETY: `LANE_MASK4_LUT` is 16B-aligned static `[u32; 4]` storage; index `& 0xF < 16`.
        unsafe { v128_load(LANE_MASK4_LUT.0[(mask & 0xF) as usize].as_ptr() as *const v128) }
    }

    /// Strict IEEE-754 reciprocal square root clamped at `1e-12`.
    /// Uses `f32x4_max` (NEVER `f32x4_pmax`) so Binaryen `wasm-opt --enable-relaxed-simd`
    /// cannot legally rewrite deterministic simulation loops into `f32x4.relaxed_max`.
    #[inline(always)]
    pub fn inv_sqrt_strict(x: F32x4) -> F32x4 {
        f32x4_div(
            f32x4_splat(1.0),
            f32x4_sqrt(f32x4_max(x, f32x4_splat(1.0e-12))),
        )
    }

    #[inline(always)]
    pub fn cmp_ge_mask(a: F32x4, b: F32x4) -> F32x4 {
        f32x4_ge(a, b)
    }

    #[inline(always)]
    pub fn cmp_lt_mask(a: F32x4, b: F32x4) -> F32x4 {
        f32x4_lt(a, b)
    }

    #[inline(always)]
    pub fn bit_and(a: F32x4, b: F32x4) -> F32x4 {
        v128_and(a, b)
    }

    #[inline(always)]
    pub fn bit_xor(a: F32x4, b: F32x4) -> F32x4 {
        v128_xor(a, b)
    }

    #[inline(always)]
    pub fn blend_mask(mask: F32x4, if_true: F32x4, if_false: F32x4) -> F32x4 {
        v128_bitselect(if_true, if_false, mask)
    }

    #[inline(always)]
    pub fn movemask4(mask: F32x4) -> u8 {
        i32x4_bitmask(mask)
    }

    /// 4x4 `f32x4` register transpose (AoSoA `[X0..3], [Y0..3], [Z0..3], [W0..3]` -> 4 AoS `vec4`s).
    #[inline(always)]
    pub fn transpose4x4(c0: F32x4, c1: F32x4, c2: F32x4, c3: F32x4) -> [F32x4; 4] {
        let t0 = i32x4_shuffle::<0, 4, 1, 5>(c0, c1); // [x0, y0, x1, y1]
        let t1 = i32x4_shuffle::<2, 6, 3, 7>(c0, c1); // [x2, y2, x3, y3]
        let t2 = i32x4_shuffle::<0, 4, 1, 5>(c2, c3); // [z0, w0, z1, w1]
        let t3 = i32x4_shuffle::<2, 6, 3, 7>(c2, c3); // [z2, w2, z3, w3]
        [
            i32x4_shuffle::<0, 1, 4, 5>(t0, t2),
            i32x4_shuffle::<2, 3, 6, 7>(t0, t2),
            i32x4_shuffle::<0, 1, 4, 5>(t1, t3),
            i32x4_shuffle::<2, 3, 6, 7>(t1, t3),
        ]
    }
}

#[cfg(target_arch = "x86_64")]
mod simd4 {
    use super::LANE_MASK4_LUT;
    use core::arch::x86_64::*;
    pub type F32x4 = __m128;

    #[inline(always)]
    pub fn load(arr: &[f32; 4]) -> F32x4 {
        unsafe { _mm_loadu_ps(arr.as_ptr()) }
    }

    #[inline(always)]
    pub fn store(arr: &mut [f32; 4], v: F32x4) {
        unsafe { _mm_storeu_ps(arr.as_mut_ptr(), v) }
    }

    #[inline(always)]
    pub fn splat(x: f32) -> F32x4 {
        unsafe { _mm_set1_ps(x) }
    }

    #[inline(always)]
    pub fn add(a: F32x4, b: F32x4) -> F32x4 {
        unsafe { _mm_add_ps(a, b) }
    }

    #[inline(always)]
    pub fn sub(a: F32x4, b: F32x4) -> F32x4 {
        unsafe { _mm_sub_ps(a, b) }
    }

    #[inline(always)]
    pub fn mul(a: F32x4, b: F32x4) -> F32x4 {
        unsafe { _mm_mul_ps(a, b) }
    }

    #[inline(always)]
    pub fn neg(a: F32x4) -> F32x4 {
        unsafe { _mm_xor_ps(a, _mm_set1_ps(-0.0)) }
    }

    #[inline(always)]
    pub fn abs(a: F32x4) -> F32x4 {
        unsafe { _mm_andnot_ps(_mm_set1_ps(-0.0), a) }
    }

    #[inline(always)]
    pub unsafe fn madd_presentation(a: F32x4, b: F32x4, c: F32x4) -> F32x4 {
        unsafe { _mm_add_ps(_mm_mul_ps(a, b), c) }
    }

    #[inline(always)]
    pub fn lane_mask4(mask: u8) -> F32x4 {
        // SAFETY: `LANE_MASK4_LUT` is 16B-aligned static `[u32; 4]` storage; index `& 0xF < 16`.
        unsafe { _mm_load_ps(LANE_MASK4_LUT.0[(mask & 0xF) as usize].as_ptr() as *const f32) }
    }

    #[inline(always)]
    pub fn inv_sqrt_strict(x: F32x4) -> F32x4 {
        unsafe {
            let safe = _mm_max_ps(x, _mm_set1_ps(1.0e-12));
            _mm_div_ps(_mm_set1_ps(1.0), _mm_sqrt_ps(safe))
        }
    }

    #[inline(always)]
    pub fn cmp_ge_mask(a: F32x4, b: F32x4) -> F32x4 {
        unsafe { _mm_cmpge_ps(a, b) }
    }

    #[inline(always)]
    pub fn cmp_lt_mask(a: F32x4, b: F32x4) -> F32x4 {
        unsafe { _mm_cmplt_ps(a, b) }
    }

    #[inline(always)]
    pub fn bit_and(a: F32x4, b: F32x4) -> F32x4 {
        unsafe { _mm_and_ps(a, b) }
    }

    #[inline(always)]
    pub fn bit_xor(a: F32x4, b: F32x4) -> F32x4 {
        unsafe { _mm_xor_ps(a, b) }
    }

    #[inline(always)]
    pub fn blend_mask(mask: F32x4, if_true: F32x4, if_false: F32x4) -> F32x4 {
        unsafe { _mm_or_ps(_mm_and_ps(mask, if_true), _mm_andnot_ps(mask, if_false)) }
    }

    #[inline(always)]
    pub fn movemask4(mask: F32x4) -> u8 {
        (unsafe { _mm_movemask_ps(mask) }) as u8
    }

    #[inline(always)]
    pub fn transpose4x4(mut r0: F32x4, mut r1: F32x4, mut r2: F32x4, mut r3: F32x4) -> [F32x4; 4] {
        unsafe {
            _MM_TRANSPOSE4_PS(&mut r0, &mut r1, &mut r2, &mut r3);
        }
        [r0, r1, r2, r3]
    }
}

#[cfg(not(any(target_arch = "wasm32", target_arch = "x86_64")))]
mod simd4 {
    use super::LANE_MASK4_LUT;
    pub type F32x4 = [f32; 4];

    #[inline(always)]
    pub fn load(arr: &[f32; 4]) -> F32x4 {
        *arr
    }
    #[inline(always)]
    pub fn store(arr: &mut [f32; 4], v: F32x4) {
        *arr = v;
    }
    #[inline(always)]
    pub fn splat(x: f32) -> F32x4 {
        [x; 4]
    }
    #[inline(always)]
    pub fn add(a: F32x4, b: F32x4) -> F32x4 {
        [a[0] + b[0], a[1] + b[1], a[2] + b[2], a[3] + b[3]]
    }
    #[inline(always)]
    pub fn sub(a: F32x4, b: F32x4) -> F32x4 {
        [a[0] - b[0], a[1] - b[1], a[2] - b[2], a[3] - b[3]]
    }
    #[inline(always)]
    pub fn mul(a: F32x4, b: F32x4) -> F32x4 {
        [a[0] * b[0], a[1] * b[1], a[2] * b[2], a[3] * b[3]]
    }
    #[inline(always)]
    pub fn neg(a: F32x4) -> F32x4 {
        [-a[0], -a[1], -a[2], -a[3]]
    }
    #[inline(always)]
    pub fn abs(a: F32x4) -> F32x4 {
        [a[0].abs(), a[1].abs(), a[2].abs(), a[3].abs()]
    }
    #[inline(always)]
    pub unsafe fn madd_presentation(a: F32x4, b: F32x4, c: F32x4) -> F32x4 {
        add(mul(a, b), c)
    }
    #[inline(always)]
    pub fn lane_mask4(mask: u8) -> F32x4 {
        let row = LANE_MASK4_LUT.0[(mask & 0xF) as usize];
        [
            f32::from_bits(row[0]),
            f32::from_bits(row[1]),
            f32::from_bits(row[2]),
            f32::from_bits(row[3]),
        ]
    }
    #[inline(always)]
    pub fn inv_sqrt_strict(x: F32x4) -> F32x4 {
        [
            1.0 / x[0].max(1.0e-12).sqrt(),
            1.0 / x[1].max(1.0e-12).sqrt(),
            1.0 / x[2].max(1.0e-12).sqrt(),
            1.0 / x[3].max(1.0e-12).sqrt(),
        ]
    }
    #[inline(always)]
    pub fn cmp_ge_mask(a: F32x4, b: F32x4) -> F32x4 {
        [
            f32::from_bits(if a[0] >= b[0] { u32::MAX } else { 0 }),
            f32::from_bits(if a[1] >= b[1] { u32::MAX } else { 0 }),
            f32::from_bits(if a[2] >= b[2] { u32::MAX } else { 0 }),
            f32::from_bits(if a[3] >= b[3] { u32::MAX } else { 0 }),
        ]
    }
    #[inline(always)]
    pub fn cmp_lt_mask(a: F32x4, b: F32x4) -> F32x4 {
        [
            f32::from_bits(if a[0] < b[0] { u32::MAX } else { 0 }),
            f32::from_bits(if a[1] < b[1] { u32::MAX } else { 0 }),
            f32::from_bits(if a[2] < b[2] { u32::MAX } else { 0 }),
            f32::from_bits(if a[3] < b[3] { u32::MAX } else { 0 }),
        ]
    }
    #[inline(always)]
    pub fn bit_and(a: F32x4, b: F32x4) -> F32x4 {
        [
            f32::from_bits(a[0].to_bits() & b[0].to_bits()),
            f32::from_bits(a[1].to_bits() & b[1].to_bits()),
            f32::from_bits(a[2].to_bits() & b[2].to_bits()),
            f32::from_bits(a[3].to_bits() & b[3].to_bits()),
        ]
    }
    #[inline(always)]
    pub fn bit_xor(a: F32x4, b: F32x4) -> F32x4 {
        [
            f32::from_bits(a[0].to_bits() ^ b[0].to_bits()),
            f32::from_bits(a[1].to_bits() ^ b[1].to_bits()),
            f32::from_bits(a[2].to_bits() ^ b[2].to_bits()),
            f32::from_bits(a[3].to_bits() ^ b[3].to_bits()),
        ]
    }
    #[inline(always)]
    pub fn blend_mask(mask: F32x4, if_true: F32x4, if_false: F32x4) -> F32x4 {
        [
            if mask[0].to_bits() != 0 {
                if_true[0]
            } else {
                if_false[0]
            },
            if mask[1].to_bits() != 0 {
                if_true[1]
            } else {
                if_false[1]
            },
            if mask[2].to_bits() != 0 {
                if_true[2]
            } else {
                if_false[2]
            },
            if mask[3].to_bits() != 0 {
                if_true[3]
            } else {
                if_false[3]
            },
        ]
    }
    #[inline(always)]
    pub fn movemask4(mask: F32x4) -> u8 {
        ((mask[0].to_bits() >> 31) as u8)
            | (((mask[1].to_bits() >> 31) as u8) << 1)
            | (((mask[2].to_bits() >> 31) as u8) << 2)
            | (((mask[3].to_bits() >> 31) as u8) << 3)
    }
    #[inline(always)]
    pub fn transpose4x4(c0: F32x4, c1: F32x4, c2: F32x4, c3: F32x4) -> [F32x4; 4] {
        [
            [c0[0], c1[0], c2[0], c3[0]],
            [c0[1], c1[1], c2[1], c3[1]],
            [c0[2], c1[2], c2[2], c3[2]],
            [c0[3], c1[3], c2[3], c3[3]],
        ]
    }
}

// ============================================================================
// 1. DETERMINISTIC TIER-B SIMD128 BALLISTIC & CROWD STEERING KERNEL (40,000 Entities)
// ============================================================================

/// Integrates all `40,000` Tier-B AoSoA entities (`mask_tier_b_crowd` + `mask_tier_b_ballistic`)
/// strictly using IEEE-754 canonical `simd128` (zero `relaxed-simd` non-determinism!).
/// Marked `#[inline(never)]` so `sim_step_frame` stays modular for fast Wasm JIT tier-up.
#[inline(never)]
pub fn step_tier_b_entities_simd(world: &mut AoSoAWorld, dt: f32) {
    if !dt.is_finite() || dt <= 0.0 {
        return;
    }
    let dt_v = simd4::splat(dt);
    let half_dt_v = simd4::splat(0.5 * dt);
    let grav_dt_v = simd4::splat(-9.81 * dt);
    let swirl_k = simd4::splat(-0.35 * dt); // Centripetal orbital steering spring toward arena center
    let floor_y = simd4::splat(0.35);
    let bounce_rest = simd4::splat(-0.82);

    // 1A. Orbital / Flocking Crowd Drones (32,000 entities)
    let bounds = &mut world.bounds;
    let transforms = &mut world.transforms;
    let motion = &mut world.motion;

    world
        .mask_tier_b_crowd
        .for_each_chunk4(|chunk_idx, lane_mask| {
            if chunk_idx >= WORLD_MAX_CHUNKS4 {
                return;
            }
            let b = &mut bounds[chunk_idx];
            let t = &mut transforms[chunk_idx];
            let m = &mut motion[chunk_idx];

            let px = simd4::load(&b.curr_px);
            let py = simd4::load(&b.curr_py);
            let pz = simd4::load(&b.curr_pz);
            let qx = simd4::load(&t.curr_qx);
            let qy = simd4::load(&t.curr_qy);
            let qz = simd4::load(&t.curr_qz);
            let qw = simd4::load(&t.curr_qw);

            // Centripetal steering acceleration: `v += -k * pos_xz` (maintains circular/elliptical crowd orbits!)
            let old_vx = simd4::load(&m.vel_x);
            let vy = simd4::load(&m.vel_y);
            let old_vz = simd4::load(&m.vel_z);
            let vx = simd4::add(old_vx, simd4::mul(px, swirl_k));
            let vz = simd4::add(old_vz, simd4::mul(pz, swirl_k));

            let nx = simd4::add(px, simd4::mul(vx, dt_v));
            let ny = simd4::add(py, simd4::mul(vy, dt_v));
            let nz = simd4::add(pz, simd4::mul(vz, dt_v));

            // Incremental world-space Y-axis quaternion integration: `(0, wy*dt/2, 0, 1) * q`:
            // rx = qx + qz * h, ry = qy + qw * h, rz = qz - qx * h, rw = qw - qy * h
            let h = simd4::mul(simd4::load(&m.spin_rate), half_dt_v);
            let rx = simd4::add(qx, simd4::mul(qz, h));
            let ry = simd4::add(qy, simd4::mul(qw, h));
            let rz = simd4::sub(qz, simd4::mul(qx, h));
            let rw = simd4::sub(qw, simd4::mul(qy, h));
            let norm_sq = simd4::add(
                simd4::add(simd4::mul(rx, rx), simd4::mul(ry, ry)),
                simd4::add(simd4::mul(rz, rz), simd4::mul(rw, rw)),
            );
            let inv_len = simd4::inv_sqrt_strict(norm_sq);
            let nqx = simd4::mul(rx, inv_len);
            let nqy = simd4::mul(ry, inv_len);
            let nqz = simd4::mul(rz, inv_len);
            let nqw = simd4::mul(rw, inv_len);

            if lane_mask == 0b1111 {
                // Fast path: homogeneous full Chunk4 (zero blending overhead)
                simd4::store(&mut t.prev_px, px);
                simd4::store(&mut t.prev_py, py);
                simd4::store(&mut t.prev_pz, pz);
                simd4::store(&mut t.prev_qx, qx);
                simd4::store(&mut t.prev_qy, qy);
                simd4::store(&mut t.prev_qz, qz);
                simd4::store(&mut t.prev_qw, qw);
                simd4::store(&mut m.vel_x, vx);
                simd4::store(&mut m.vel_z, vz);
                simd4::store(&mut b.curr_px, nx);
                simd4::store(&mut b.curr_py, ny);
                simd4::store(&mut b.curr_pz, nz);
                simd4::store(&mut t.curr_qx, nqx);
                simd4::store(&mut t.curr_qy, nqy);
                simd4::store(&mut t.curr_qz, nqz);
                simd4::store(&mut t.curr_qw, nqw);
            } else {
                // Partial Chunk4: blend strictly on active lanes so adjacent lanes are untouched!
                let lm = simd4::lane_mask4(lane_mask);
                let old_ppx = simd4::load(&t.prev_px);
                let old_ppy = simd4::load(&t.prev_py);
                let old_ppz = simd4::load(&t.prev_pz);
                let old_pqx = simd4::load(&t.prev_qx);
                let old_pqy = simd4::load(&t.prev_qy);
                let old_pqz = simd4::load(&t.prev_qz);
                let old_pqw = simd4::load(&t.prev_qw);
                simd4::store(&mut t.prev_px, simd4::blend_mask(lm, px, old_ppx));
                simd4::store(&mut t.prev_py, simd4::blend_mask(lm, py, old_ppy));
                simd4::store(&mut t.prev_pz, simd4::blend_mask(lm, pz, old_ppz));
                simd4::store(&mut t.prev_qx, simd4::blend_mask(lm, qx, old_pqx));
                simd4::store(&mut t.prev_qy, simd4::blend_mask(lm, qy, old_pqy));
                simd4::store(&mut t.prev_qz, simd4::blend_mask(lm, qz, old_pqz));
                simd4::store(&mut t.prev_qw, simd4::blend_mask(lm, qw, old_pqw));
                simd4::store(&mut m.vel_x, simd4::blend_mask(lm, vx, old_vx));
                simd4::store(&mut m.vel_z, simd4::blend_mask(lm, vz, old_vz));
                simd4::store(&mut b.curr_px, simd4::blend_mask(lm, nx, px));
                simd4::store(&mut b.curr_py, simd4::blend_mask(lm, ny, py));
                simd4::store(&mut b.curr_pz, simd4::blend_mask(lm, nz, pz));
                simd4::store(&mut t.curr_qx, simd4::blend_mask(lm, nqx, qx));
                simd4::store(&mut t.curr_qy, simd4::blend_mask(lm, nqy, qy));
                simd4::store(&mut t.curr_qz, simd4::blend_mask(lm, nqz, qz));
                simd4::store(&mut t.curr_qw, simd4::blend_mask(lm, nqw, qw));
            }
        });

    // 1B. Ballistic / Bouncing Energy Shards (8,000 entities)
    let wall_limit = simd4::splat(95.0);
    let neg_wall_limit = simd4::splat(-95.0);

    world
        .mask_tier_b_ballistic
        .for_each_chunk4(|chunk_idx, lane_mask| {
            if chunk_idx >= WORLD_MAX_CHUNKS4 {
                return;
            }
            let b = &mut bounds[chunk_idx];
            let t = &mut transforms[chunk_idx];
            let m = &mut motion[chunk_idx];

            let px = simd4::load(&b.curr_px);
            let py = simd4::load(&b.curr_py);
            let pz = simd4::load(&b.curr_pz);
            let qx = simd4::load(&t.curr_qx);
            let qy = simd4::load(&t.curr_qy);
            let qz = simd4::load(&t.curr_qz);
            let qw = simd4::load(&t.curr_qw);

            let old_vx = simd4::load(&m.vel_x);
            let old_vy = simd4::load(&m.vel_y);
            let old_vz = simd4::load(&m.vel_z);

            let mut vx = old_vx;
            let mut vy = simd4::add(old_vy, grav_dt_v);
            let mut vz = old_vz;

            let mut nx = simd4::add(px, simd4::mul(vx, dt_v));
            let mut ny = simd4::add(py, simd4::mul(vy, dt_v));
            let mut nz = simd4::add(pz, simd4::mul(vz, dt_v));

            // Branchless SIMD ground bounce (`ny < floor_y`)
            let hit_floor = simd4::cmp_lt_mask(ny, floor_y);
            ny = simd4::blend_mask(hit_floor, floor_y, ny);
            let bounced_vy = simd4::mul(vy, bounce_rest);
            // Ensure upward velocity never decays into floor trap
            let min_bounce_vy = simd4::splat(6.5);
            let high_enough = simd4::cmp_ge_mask(bounced_vy, min_bounce_vy);
            let restored_vy = simd4::blend_mask(high_enough, bounced_vy, simd4::splat(11.0));
            vy = simd4::blend_mask(hit_floor, restored_vy, vy);

            // Branchless SIMD arena boundary reflection (`|nx| >= 95` or `|nz| >= 95`):
            // force inward sign (`-|v|` at `+95`, `+|v|` at `-95`) so inward-moving shards never flip outward.
            let abs_vx = simd4::abs(vx);
            let hit_x_hi = simd4::cmp_ge_mask(nx, wall_limit);
            let hit_x_lo = simd4::cmp_lt_mask(nx, neg_wall_limit);
            vx = simd4::blend_mask(hit_x_hi, simd4::neg(abs_vx), vx);
            vx = simd4::blend_mask(hit_x_lo, abs_vx, vx);
            nx = simd4::blend_mask(hit_x_hi, wall_limit, nx);
            nx = simd4::blend_mask(hit_x_lo, neg_wall_limit, nx);

            let abs_vz = simd4::abs(vz);
            let hit_z_hi = simd4::cmp_ge_mask(nz, wall_limit);
            let hit_z_lo = simd4::cmp_lt_mask(nz, neg_wall_limit);
            vz = simd4::blend_mask(hit_z_hi, simd4::neg(abs_vz), vz);
            vz = simd4::blend_mask(hit_z_lo, abs_vz, vz);
            nz = simd4::blend_mask(hit_z_hi, wall_limit, nz);
            nz = simd4::blend_mask(hit_z_lo, neg_wall_limit, nz);

            // Local X-axis spin integration: `q * (h, 0, 0, 1)`
            let h = simd4::mul(simd4::load(&m.spin_rate), half_dt_v);
            let rx = simd4::add(qx, simd4::mul(qw, h));
            let ry = simd4::add(qy, simd4::mul(qz, h));
            let rz = simd4::sub(qz, simd4::mul(qy, h));
            let rw = simd4::sub(qw, simd4::mul(qx, h));
            let norm_sq = simd4::add(
                simd4::add(simd4::mul(rx, rx), simd4::mul(ry, ry)),
                simd4::add(simd4::mul(rz, rz), simd4::mul(rw, rw)),
            );
            let inv_len = simd4::inv_sqrt_strict(norm_sq);
            let nqx = simd4::mul(rx, inv_len);
            let nqy = simd4::mul(ry, inv_len);
            let nqz = simd4::mul(rz, inv_len);
            let nqw = simd4::mul(rw, inv_len);

            if lane_mask == 0b1111 {
                simd4::store(&mut t.prev_px, px);
                simd4::store(&mut t.prev_py, py);
                simd4::store(&mut t.prev_pz, pz);
                simd4::store(&mut t.prev_qx, qx);
                simd4::store(&mut t.prev_qy, qy);
                simd4::store(&mut t.prev_qz, qz);
                simd4::store(&mut t.prev_qw, qw);
                simd4::store(&mut m.vel_x, vx);
                simd4::store(&mut m.vel_y, vy);
                simd4::store(&mut m.vel_z, vz);
                simd4::store(&mut b.curr_px, nx);
                simd4::store(&mut b.curr_py, ny);
                simd4::store(&mut b.curr_pz, nz);
                simd4::store(&mut t.curr_qx, nqx);
                simd4::store(&mut t.curr_qy, nqy);
                simd4::store(&mut t.curr_qz, nqz);
                simd4::store(&mut t.curr_qw, nqw);
            } else {
                let lm = simd4::lane_mask4(lane_mask);
                let old_ppx = simd4::load(&t.prev_px);
                let old_ppy = simd4::load(&t.prev_py);
                let old_ppz = simd4::load(&t.prev_pz);
                let old_pqx = simd4::load(&t.prev_qx);
                let old_pqy = simd4::load(&t.prev_qy);
                let old_pqz = simd4::load(&t.prev_qz);
                let old_pqw = simd4::load(&t.prev_qw);
                simd4::store(&mut t.prev_px, simd4::blend_mask(lm, px, old_ppx));
                simd4::store(&mut t.prev_py, simd4::blend_mask(lm, py, old_ppy));
                simd4::store(&mut t.prev_pz, simd4::blend_mask(lm, pz, old_ppz));
                simd4::store(&mut t.prev_qx, simd4::blend_mask(lm, qx, old_pqx));
                simd4::store(&mut t.prev_qy, simd4::blend_mask(lm, qy, old_pqy));
                simd4::store(&mut t.prev_qz, simd4::blend_mask(lm, qz, old_pqz));
                simd4::store(&mut t.prev_qw, simd4::blend_mask(lm, qw, old_pqw));
                simd4::store(&mut m.vel_x, simd4::blend_mask(lm, vx, old_vx));
                simd4::store(&mut m.vel_y, simd4::blend_mask(lm, vy, old_vy));
                simd4::store(&mut m.vel_z, simd4::blend_mask(lm, vz, old_vz));
                simd4::store(&mut b.curr_px, simd4::blend_mask(lm, nx, px));
                simd4::store(&mut b.curr_py, simd4::blend_mask(lm, ny, py));
                simd4::store(&mut b.curr_pz, simd4::blend_mask(lm, nz, pz));
                simd4::store(&mut t.curr_qx, simd4::blend_mask(lm, nqx, qx));
                simd4::store(&mut t.curr_qy, simd4::blend_mask(lm, nqy, qy));
                simd4::store(&mut t.curr_qz, simd4::blend_mask(lm, nqz, qz));
                simd4::store(&mut t.curr_qw, simd4::blend_mask(lm, nqw, qw));
            }
        });
}

// ============================================================================
// 2. PRESENTATION KERNEL: 6-PLANE SIMD FRUSTUM CULL + LAZY NLERP + COMPACTION
// ============================================================================

/// Tests a single 64-byte `SpatialBoundsChunk4` against 6 frustum planes in 4-wide SIMD,
/// returning a 4-bit visibility mask (`0b0000..=0b1111`).
#[cfg_attr(
    all(target_arch = "wasm32", feature = "relaxed-simd"),
    target_feature(enable = "relaxed-simd")
)]
#[inline]
pub(crate) unsafe fn test_chunk4_frustum_simd(
    b: &SpatialBoundsChunk4,
    p_nx: &[simd4::F32x4; 6],
    p_ny: &[simd4::F32x4; 6],
    p_nz: &[simd4::F32x4; 6],
    p_d: &[simd4::F32x4; 6],
) -> u8 {
    let px = simd4::load(&b.curr_px);
    let py = simd4::load(&b.curr_py);
    let pz = simd4::load(&b.curr_pz);
    let neg_rad = simd4::neg(simd4::load(&b.bound_radius_padded));

    // Plane 0 (Left)
    let mut dist0 = simd4::madd_presentation(p_nx[0], px, p_d[0]);
    dist0 = simd4::madd_presentation(p_ny[0], py, dist0);
    dist0 = simd4::madd_presentation(p_nz[0], pz, dist0);
    let mut inside = simd4::cmp_ge_mask(dist0, neg_rad);

    // Plane 1 (Right)
    let mut dist1 = simd4::madd_presentation(p_nx[1], px, p_d[1]);
    dist1 = simd4::madd_presentation(p_ny[1], py, dist1);
    dist1 = simd4::madd_presentation(p_nz[1], pz, dist1);
    inside = simd4::bit_and(inside, simd4::cmp_ge_mask(dist1, neg_rad));

    // Early out after Left+Right horizontal cone check (rejects ~60% of 360-deg arena in 6 FMAs!)
    if simd4::movemask4(inside) == 0 {
        return 0;
    }

    // Planes 2..6 (Bottom, Top, Near, Far)
    for i in 2..6 {
        let mut d = simd4::madd_presentation(p_nx[i], px, p_d[i]);
        d = simd4::madd_presentation(p_ny[i], py, d);
        d = simd4::madd_presentation(p_nz[i], pz, d);
        inside = simd4::bit_and(inside, simd4::cmp_ge_mask(d, neg_rad));
    }

    simd4::movemask4(inside)
}

/// Interpolates (`alpha`) a visible `Chunk4`'s position (`lerp`) and unit quaternion
/// (shortest-path hemisphere-aligned `nlerp`) in 4-wide SIMD and transposes into 4 AoS records.
#[cfg_attr(
    all(target_arch = "wasm32", feature = "relaxed-simd"),
    target_feature(enable = "relaxed-simd")
)]
#[inline]
unsafe fn interpolate_and_transpose_chunk4_simd(
    b: &SpatialBoundsChunk4,
    t: &KinematicsTransformChunk4,
    alpha_v: simd4::F32x4,
) -> [RenderInstanceRecord; 4] {
    let prev_px = simd4::load(&t.prev_px);
    let prev_py = simd4::load(&t.prev_py);
    let prev_pz = simd4::load(&t.prev_pz);
    let scale = simd4::load(&t.uniform_scale);

    let curr_px = simd4::load(&b.curr_px);
    let curr_py = simd4::load(&b.curr_py);
    let curr_pz = simd4::load(&b.curr_pz);

    let ix = simd4::madd_presentation(simd4::sub(curr_px, prev_px), alpha_v, prev_px);
    let iy = simd4::madd_presentation(simd4::sub(curr_py, prev_py), alpha_v, prev_py);
    let iz = simd4::madd_presentation(simd4::sub(curr_pz, prev_pz), alpha_v, prev_pz);

    let pqx = simd4::load(&t.prev_qx);
    let pqy = simd4::load(&t.prev_qy);
    let pqz = simd4::load(&t.prev_qz);
    let pqw = simd4::load(&t.prev_qw);

    let cqx = simd4::load(&t.curr_qx);
    let cqy = simd4::load(&t.curr_qy);
    let cqz = simd4::load(&t.curr_qz);
    let cqw = simd4::load(&t.curr_qw);

    // Shortest-path quaternion hemisphere flip: if dot(prev_q, curr_q) < 0, negate curr_q
    let dot = simd4::add(
        simd4::add(simd4::mul(pqx, cqx), simd4::mul(pqy, cqy)),
        simd4::add(simd4::mul(pqz, cqz), simd4::mul(pqw, cqw)),
    );
    let neg_mask = simd4::cmp_lt_mask(dot, simd4::splat(0.0));
    let sign_bit = simd4::bit_and(neg_mask, simd4::splat(-0.0));
    let adj_qx = simd4::bit_xor(cqx, sign_bit);
    let adj_qy = simd4::bit_xor(cqy, sign_bit);
    let adj_qz = simd4::bit_xor(cqz, sign_bit);
    let adj_qw = simd4::bit_xor(cqw, sign_bit);

    let uqx = simd4::madd_presentation(simd4::sub(adj_qx, pqx), alpha_v, pqx);
    let uqy = simd4::madd_presentation(simd4::sub(adj_qy, pqy), alpha_v, pqy);
    let uqz = simd4::madd_presentation(simd4::sub(adj_qz, pqz), alpha_v, pqz);
    let uqw = simd4::madd_presentation(simd4::sub(adj_qw, pqw), alpha_v, pqw);

    let q_norm_sq = simd4::add(
        simd4::add(simd4::mul(uqx, uqx), simd4::mul(uqy, uqy)),
        simd4::add(simd4::mul(uqz, uqz), simd4::mul(uqw, uqw)),
    );
    // Degenerate zero or NaN quaternion (`!(q_norm_sq >= 1e-12)`) blends cleanly to identity `[0, 0, 0, 1]`.
    let valid_q = simd4::cmp_ge_mask(q_norm_sq, simd4::splat(1.0e-12));
    let inv_q = simd4::inv_sqrt_strict(q_norm_sq);
    let zero_v = simd4::splat(0.0);
    let one_v = simd4::splat(1.0);
    let mut nqx = simd4::blend_mask(valid_q, simd4::mul(uqx, inv_q), zero_v);
    let mut nqy = simd4::blend_mask(valid_q, simd4::mul(uqy, inv_q), zero_v);
    let mut nqz = simd4::blend_mask(valid_q, simd4::mul(uqz, inv_q), zero_v);
    let mut nqw = simd4::blend_mask(valid_q, simd4::mul(uqw, inv_q), one_v);

    // Canonical hemisphere (`quat.w >= 0`, RTR4 §4.3)
    let w_neg = simd4::cmp_lt_mask(nqw, simd4::splat(0.0));
    let w_flip = simd4::bit_and(w_neg, simd4::splat(-0.0));
    nqx = simd4::bit_xor(nqx, w_flip);
    nqy = simd4::bit_xor(nqy, w_flip);
    nqz = simd4::bit_xor(nqz, w_flip);
    nqw = simd4::bit_xor(nqw, w_flip);

    // 4x4 SIMD transpose: AoSoA lanes -> 4 AoS `vec4<f32>`s
    let pos_aos = simd4::transpose4x4(ix, iy, iz, scale);
    let rot_aos = simd4::transpose4x4(nqx, nqy, nqz, nqw);

    let mut out = [RenderInstanceRecord::identity(); 4];
    for lane in 0..4 {
        simd4::store(&mut out[lane].pos_scale, pos_aos[lane]);
        simd4::store(&mut out[lane].rot_quat, rot_aos[lane]);
    }
    out
}

/// Executes 2-pass Zero-Alloc Arena-Backed SIMD Frustum Culling + Lazy Interpolation + Bucket Compaction.
///
/// Returns `(total_visible_instances, active_bucket_count)`.
pub fn cull_and_compact_visible_instances(
    world: &AoSoAWorld,
    frustum: &FrustumPlanes,
    interp_alpha: f32,
    arena: &mut FrameBumpArena,
    out_instances: &mut [RenderInstanceRecord; RENDER_MAX_INSTANCES],
    out_buckets: &mut [RenderBucketDescriptor; RENDER_MAX_BUCKETS],
) -> (u32, u32) {
    // SAFETY: When built with `--features relaxed-simd` on `wasm32`, the host loads
    // `engine_sim_relaxed.wasm` only after runtime `supportsWasmRelaxedSimd()` validation.
    // All other targets / baseline `simd128` execute strictly standard SIMD instructions.
    unsafe {
        cull_and_compact_visible_instances_inner(
            world,
            frustum,
            interp_alpha,
            arena,
            out_instances,
            out_buckets,
        )
    }
}

#[cfg_attr(
    all(target_arch = "wasm32", feature = "relaxed-simd"),
    target_feature(enable = "relaxed-simd")
)]
#[inline(never)]
unsafe fn cull_and_compact_visible_instances_inner(
    world: &AoSoAWorld,
    frustum: &FrustumPlanes,
    interp_alpha: f32,
    arena: &mut FrameBumpArena,
    out_instances: &mut [RenderInstanceRecord; RENDER_MAX_INSTANCES],
    out_buckets: &mut [RenderBucketDescriptor; RENDER_MAX_BUCKETS],
) -> (u32, u32) {
    let p_nx = [
        simd4::splat(frustum.planes[0][0]),
        simd4::splat(frustum.planes[1][0]),
        simd4::splat(frustum.planes[2][0]),
        simd4::splat(frustum.planes[3][0]),
        simd4::splat(frustum.planes[4][0]),
        simd4::splat(frustum.planes[5][0]),
    ];
    let p_ny = [
        simd4::splat(frustum.planes[0][1]),
        simd4::splat(frustum.planes[1][1]),
        simd4::splat(frustum.planes[2][1]),
        simd4::splat(frustum.planes[3][1]),
        simd4::splat(frustum.planes[4][1]),
        simd4::splat(frustum.planes[5][1]),
    ];
    let p_nz = [
        simd4::splat(frustum.planes[0][2]),
        simd4::splat(frustum.planes[1][2]),
        simd4::splat(frustum.planes[2][2]),
        simd4::splat(frustum.planes[3][2]),
        simd4::splat(frustum.planes[4][2]),
        simd4::splat(frustum.planes[5][2]),
    ];
    let p_d = [
        simd4::splat(frustum.planes[0][3]),
        simd4::splat(frustum.planes[1][3]),
        simd4::splat(frustum.planes[2][3]),
        simd4::splat(frustum.planes[3][3]),
        simd4::splat(frustum.planes[4][3]),
        simd4::splat(frustum.planes[5][3]),
    ];

    let mut bucket_counts = [0u32; WORLD_COHORT_BUCKETS];
    let Some(mut visible_chunks) =
        arena.alloc_uninit_cursor::<VisibleChunkEntry>(WORLD_MAX_CHUNKS4)
    else {
        return (0, 0);
    };

    // PASS 1: Scan ONLY Hot Stream A (`SpatialBoundsChunk4`, 64 B / 4 entities).
    // Off-screen chunks (~75-85% of world) NEVER pull `KinematicsTransformChunk4` (192 B) into L1D!
    let bounds = &world.bounds;
    let entity_bucket = &world.entity_bucket;

    world
        .mask_renderable
        .for_each_chunk4(|chunk_idx, active_lane_mask| {
            if chunk_idx >= WORLD_MAX_CHUNKS4 {
                return;
            }
            let frustum_mask =
                test_chunk4_frustum_simd(&bounds[chunk_idx], &p_nx, &p_ny, &p_nz, &p_d);
            let vis_mask = frustum_mask & active_lane_mask;
            if vis_mask != 0 {
                let _ = visible_chunks.push(VisibleChunkEntry {
                    chunk_idx: chunk_idx as u16,
                    vis_mask,
                    _pad: 0,
                });
                let base_entity = chunk_idx << 2;
                let mut m = vis_mask;
                while m != 0 {
                    let lane = m.trailing_zeros() as usize;
                    m &= m - 1;
                    let b_id =
                        (entity_bucket[base_entity + lane] as usize) & (WORLD_COHORT_BUCKETS - 1);
                    bucket_counts[b_id] += 1;
                }
            }
        });

    // Prefix sum across the 32 cohort buckets, clamping gracefully to `RENDER_MAX_INSTANCES`.
    let mut bucket_cursors = [0u32; WORLD_COHORT_BUCKETS];
    let mut bucket_limits = [0u32; WORLD_COHORT_BUCKETS];
    let mut total_visible: u32 = 0;
    let mut active_buckets: usize = 0;

    for b_id in 0..WORLD_COHORT_BUCKETS {
        let count = bucket_counts[b_id];
        if count == 0 {
            continue;
        }
        let room = (RENDER_MAX_INSTANCES as u32).saturating_sub(total_visible);
        let clamped_count = count.min(room);
        if clamped_count == 0 || active_buckets >= RENDER_MAX_BUCKETS {
            break;
        }
        let first = total_visible;
        bucket_cursors[b_id] = first;
        bucket_limits[b_id] = first + clamped_count;

        let archetype = world.cohorts[b_id];
        out_buckets[active_buckets] = RenderBucketDescriptor {
            mesh_id: archetype.mesh_id,
            material_id: archetype.material_id,
            first_instance: first,
            instance_count: clamped_count,
        };
        active_buckets += 1;
        total_visible += clamped_count;
    }

    if total_visible == 0 {
        return (0, 0);
    }

    // PASS 2: Lazy fetch of `KinematicsTransformChunk4` ONLY for surviving visible chunks,
    // SIMD `lerp` + shortest-path `nlerp` + 4x4 transpose + scatter into contiguous bucket slices!
    let safe_alpha = if interp_alpha.is_finite() {
        interp_alpha.clamp(0.0, 1.0)
    } else {
        0.0
    };
    let alpha_v = simd4::splat(safe_alpha);
    let transforms = &world.transforms;

    for entry in visible_chunks.as_slice() {
        let chunk_idx = entry.chunk_idx as usize;
        let records4 = interpolate_and_transpose_chunk4_simd(
            &bounds[chunk_idx],
            &transforms[chunk_idx],
            alpha_v,
        );
        let base_entity = chunk_idx << 2;
        let mut m = entry.vis_mask;
        while m != 0 {
            let lane = m.trailing_zeros() as usize;
            m &= m - 1;
            let b_id = (entity_bucket[base_entity + lane] as usize) & (WORLD_COHORT_BUCKETS - 1);
            let dst = bucket_cursors[b_id];
            if dst < bucket_limits[b_id] {
                out_instances[dst as usize] = records4[lane];
                bucket_cursors[b_id] = dst + 1;
            }
        }
    }

    (total_visible, active_buckets as u32)
}
