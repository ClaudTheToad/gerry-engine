//! Hardware 4-Wide SIMD (`simd128` / `relaxed-simd` / `x86_64` SSE2) Simulation & Culling Kernels.
//!
//! Strict Determinism Boundary:
//! - **Deterministic Simulation (`step_tier_b_entities_simd`)**: Uses ONLY strict IEEE-754
//!   `simd128` / SSE2 operations (`add`, `sub`, `mul`, `div`, `sqrt`) — NEVER `relaxed-simd`!
//! - **Ephemeral Presentation (`cull_and_compact_visible_instances`)**: Function-scoped
//!   `#[target_feature(enable = "relaxed-simd")]` emits `f32x4_relaxed_madd` ONLY inside
//!   culling/interpolation when built with `--features relaxed-simd` on `wasm32`, guaranteeing
//!   zero `relaxed_*` opcodes leak into Rapier3D, Parry3D, or Tier-B physics.

use crate::anim::{
    AnimWorld, ANIM_FLAG_EMIT_EVENTS, ANIM_FLAG_FINISHED, ANIM_FLAG_LOOP, ANIM_FLAG_PLAYING,
    VAT_MAX_PHASE_F32,
};
use crate::aosoa::{
    AoSoAWorld, KinematicsTransformChunk4, NavChunk4, SpatialBoundsChunk4, WORLD_COHORT_BUCKETS,
    WORLD_MAX_CHUNKS4, WORLD_MAX_ENTITIES,
};
use crate::arena::FrameBumpArena;
use crate::entities::EntityRegistry;
use gerry_abi::{
    pack_render_entity_meta, GameEvent, GameEventBuffer, RenderAnimHeader, RenderBucketDescriptor,
    RenderHeroRecord, RenderInstanceRecord, GAME_EVENT_ANIM_CLIP_MARKER, GAME_NONE_ENTITY,
    RENDER_ANIM_MAX_INSTANCES, RENDER_HERO_MAX_COUNT, RENDER_HERO_TABLE_MAGIC, RENDER_MAX_BUCKETS,
    RENDER_MAX_INSTANCES,
};
use gerry_polish::{PolishWorld, LOD_TIER_CULLED};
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
/// `_pad` packs 4 x 2-bit distance LODs `(lod << (lane * 2))` for `mask_lod_crowd` lanes.
#[repr(C)]
#[derive(Copy, Clone)]
struct VisibleChunkEntry {
    chunk_idx: u16,
    vis_mask: u8,
    _pad: u8,
}

#[derive(Copy, Clone)]
struct HeroCandidate {
    dist_sq: f32,
    entity_id: u32,
    eff_bucket: u8,
}

impl HeroCandidate {
    const EMPTY: Self = Self {
        dist_sq: f32::INFINITY,
        entity_id: u32::MAX,
        eff_bucket: 0,
    };
}

#[inline(always)]
fn hero_is_better(a: &HeroCandidate, b: &HeroCandidate) -> bool {
    a.dist_sq < b.dist_sq || (a.dist_sq == b.dist_sq && a.entity_id < b.entity_id)
}

#[inline(never)]
fn sort_and_publish_heroes(
    world: &AoSoAWorld,
    anim: &mut AnimWorld,
    entities: Option<&EntityRegistry>,
    top: &mut [HeroCandidate; RENDER_HERO_MAX_COUNT],
    count: usize,
    safe_alpha: f32,
    out_promoted_ids: &mut [u32; RENDER_HERO_MAX_COUNT],
) -> usize {
    let n = count.min(RENDER_HERO_MAX_COUNT);
    for i in 1..n {
        let key = top[i];
        let mut j = i;
        while j > 0 && hero_is_better(&key, &top[j - 1]) {
            top[j] = top[j - 1];
            j -= 1;
        }
        top[j] = key;
    }

    anim.hero_table.magic = RENDER_HERO_TABLE_MAGIC;
    anim.hero_table.max_heroes = RENDER_HERO_MAX_COUNT as u32;
    anim.hero_table.count = n as u32;
    anim.promoted_hero_entities.fill(u32::MAX);

    for i in 0..n {
        let eid = top[i].entity_id;
        out_promoted_ids[i] = eid;
        anim.promoted_hero_entities[i] = eid;

        let idx = eid as usize;
        let chunk = idx >> 2;
        let lane = idx & 3;
        let b = &world.bounds[chunk];
        let t = &world.transforms[chunk];

        let px = t.prev_px[lane] + (b.curr_px[lane] - t.prev_px[lane]) * safe_alpha;
        let py = t.prev_py[lane] + (b.curr_py[lane] - t.prev_py[lane]) * safe_alpha;
        let pz = t.prev_pz[lane] + (b.curr_pz[lane] - t.prev_pz[lane]) * safe_alpha;
        let sc = t.uniform_scale[lane];

        let pq = [
            t.prev_qx[lane],
            t.prev_qy[lane],
            t.prev_qz[lane],
            t.prev_qw[lane],
        ];
        let mut cq = [
            t.curr_qx[lane],
            t.curr_qy[lane],
            t.curr_qz[lane],
            t.curr_qw[lane],
        ];
        let dot = pq[0] * cq[0] + pq[1] * cq[1] + pq[2] * cq[2] + pq[3] * cq[3];
        if dot < 0.0 {
            cq = [-cq[0], -cq[1], -cq[2], -cq[3]];
        }
        let mut q = [
            pq[0] + (cq[0] - pq[0]) * safe_alpha,
            pq[1] + (cq[1] - pq[1]) * safe_alpha,
            pq[2] + (cq[2] - pq[2]) * safe_alpha,
            pq[3] + (cq[3] - pq[3]) * safe_alpha,
        ];
        let qn = q[0] * q[0] + q[1] * q[1] + q[2] * q[2] + q[3] * q[3];
        if qn.is_finite() && qn >= 1.0e-12 {
            let inv = 1.0 / qn.sqrt();
            q = [q[0] * inv, q[1] * inv, q[2] * inv, q[3] * inv];
        } else {
            q = [0.0, 0.0, 0.0, 1.0];
        }
        if q[3] < 0.0 {
            q = [-q[0], -q[1], -q[2], -q[3]];
        }

        let (arch, h_flags) = if let Some(local) = anim.anim_index_of(eid) {
            let ch = &anim.chunks[local >> 2];
            let l = local & 3;
            (ch.archetype_id[l] as u32, ch.flags[l] as u32)
        } else {
            (0, 0)
        };
        let handle = entities
            .map(|r| {
                let h = r.handle_at(eid);
                if h == GAME_NONE_ENTITY {
                    eid
                } else {
                    h
                }
            })
            .unwrap_or(eid);

        anim.hero_table.heroes[i] = RenderHeroRecord {
            pos_scale: [px, py, pz, sc],
            rot_quat: q,
            anim: anim.encode_record(eid, safe_alpha),
            entity_id: handle,
            archetype_id: arch,
            flags: h_flags,
            _reserved: 0,
        };
    }

    anim.hero_table.heroes[n..RENDER_HERO_MAX_COUNT].fill(RenderHeroRecord::zeroed());
    n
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
#[allow(dead_code)]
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

    #[inline(always)]
    pub fn div(a: F32x4, b: F32x4) -> F32x4 {
        f32x4_div(a, b)
    }

    /// Strict IEEE-754 lane-wise min (NEVER `f32x4_pmin`, preventing relaxed-simd rewrite).
    #[inline(always)]
    pub fn min(a: F32x4, b: F32x4) -> F32x4 {
        f32x4_min(a, b)
    }

    /// Strict IEEE-754 lane-wise max (NEVER `f32x4_pmax`, preventing relaxed-simd rewrite).
    #[inline(always)]
    pub fn max(a: F32x4, b: F32x4) -> F32x4 {
        f32x4_max(a, b)
    }

    #[inline(always)]
    pub fn bitmask(mask: F32x4) -> u8 {
        i32x4_bitmask(mask)
    }

    #[inline(always)]
    pub fn and_not(keep: F32x4, clear_mask: F32x4) -> F32x4 {
        v128_andnot(keep, clear_mask)
    }

    #[inline(always)]
    pub fn hsum(a: F32x4) -> f32 {
        (f32x4_extract_lane::<0>(a) + f32x4_extract_lane::<1>(a))
            + (f32x4_extract_lane::<2>(a) + f32x4_extract_lane::<3>(a))
    }

    /// Loads 4 packed `(x16 | z16 << 16)` positions and unpacks them to `(F32x4, F32x4)`.
    ///
    /// # Safety
    /// `ptr` must be valid to read 16 bytes (4 contiguous `u32` words).
    #[inline(always)]
    pub unsafe fn load_packed_xz(
        ptr: *const u32,
        inv_scale: F32x4,
        off_x: F32x4,
        off_z: F32x4,
    ) -> (F32x4, F32x4) {
        let v = unsafe { v128_load(ptr as *const v128) };
        let xi = v128_and(v, u32x4_splat(0xFFFF));
        let zi = u32x4_shr(v, 16);
        let xf = f32x4_convert_u32x4(xi);
        let zf = f32x4_convert_u32x4(zi);
        (
            add(mul(xf, inv_scale), off_x),
            add(mul(zf, inv_scale), off_z),
        )
    }

    pub type U16x8 = v128;

    #[inline(always)]
    pub fn u16x8_splat(val: u16) -> U16x8 {
        core::arch::wasm32::u16x8_splat(val)
    }

    #[inline(always)]
    pub unsafe fn u16x8_load_unaligned(ptr: *const u16) -> U16x8 {
        unsafe { v128_load(ptr as *const v128) }
    }

    #[inline(always)]
    pub unsafe fn u16x8_load_u8_zero_ext(ptr: *const u8) -> U16x8 {
        unsafe { u16x8_extend_low_u8x16(v128_load64_zero(ptr as *const u64)) }
    }

    #[inline(always)]
    pub fn u16x8_min(a: U16x8, b: U16x8) -> U16x8 {
        core::arch::wasm32::u16x8_min(a, b)
    }

    #[inline(always)]
    pub fn u16x8_eq(a: U16x8, b: U16x8) -> U16x8 {
        core::arch::wasm32::u16x8_eq(a, b)
    }

    #[inline(always)]
    pub fn u16x8_lt(a: U16x8, b: U16x8) -> U16x8 {
        core::arch::wasm32::u16x8_lt(a, b)
    }

    #[inline(always)]
    pub fn u16x8_or(a: U16x8, b: U16x8) -> U16x8 {
        v128_or(a, b)
    }

    #[inline(always)]
    pub fn u16x8_and(a: U16x8, b: U16x8) -> U16x8 {
        v128_and(a, b)
    }

    #[inline(always)]
    pub fn u16x8_bitselect(mask: U16x8, if_true: U16x8, if_false: U16x8) -> U16x8 {
        v128_bitselect(if_true, if_false, mask)
    }

    #[inline(always)]
    pub unsafe fn u16x8_store_low_bytes(out_ptr: *mut u8, v: U16x8) {
        let packed = u8x16_narrow_i16x8(v, v);
        unsafe {
            v128_store64_lane::<0>(packed, out_ptr as *mut u64);
        }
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
#[allow(dead_code)]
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
    pub fn div(a: F32x4, b: F32x4) -> F32x4 {
        unsafe { _mm_div_ps(a, b) }
    }

    #[inline(always)]
    pub fn min(a: F32x4, b: F32x4) -> F32x4 {
        unsafe { _mm_min_ps(a, b) }
    }

    #[inline(always)]
    pub fn max(a: F32x4, b: F32x4) -> F32x4 {
        unsafe { _mm_max_ps(a, b) }
    }

    #[inline(always)]
    pub fn bitmask(mask: F32x4) -> u8 {
        movemask4(mask)
    }

    #[inline(always)]
    pub fn and_not(keep: F32x4, clear_mask: F32x4) -> F32x4 {
        unsafe { _mm_andnot_ps(clear_mask, keep) }
    }

    #[inline(always)]
    pub fn hsum(a: F32x4) -> f32 {
        let mut tmp = [0.0f32; 4];
        store(&mut tmp, a);
        (tmp[0] + tmp[1]) + (tmp[2] + tmp[3])
    }

    #[inline(always)]
    pub unsafe fn load_packed_xz(
        ptr: *const u32,
        inv_scale: F32x4,
        off_x: F32x4,
        off_z: F32x4,
    ) -> (F32x4, F32x4) {
        unsafe {
            let v = _mm_loadu_si128(ptr as *const __m128i);
            let mask16 = _mm_set1_epi32(0xFFFF);
            let xi = _mm_and_si128(v, mask16);
            let zi = _mm_srli_epi32(v, 16);
            let xf = _mm_cvtepi32_ps(xi);
            let zf = _mm_cvtepi32_ps(zi);
            (
                add(mul(xf, inv_scale), off_x),
                add(mul(zf, inv_scale), off_z),
            )
        }
    }

    pub type U16x8 = __m128i;

    #[inline(always)]
    pub fn u16x8_splat(val: u16) -> U16x8 {
        unsafe { _mm_set1_epi16(val as i16) }
    }

    #[inline(always)]
    pub unsafe fn u16x8_load_unaligned(ptr: *const u16) -> U16x8 {
        unsafe { _mm_loadu_si128(ptr as *const __m128i) }
    }

    #[inline(always)]
    pub unsafe fn u16x8_load_u8_zero_ext(ptr: *const u8) -> U16x8 {
        unsafe {
            let v = _mm_loadl_epi64(ptr as *const __m128i);
            _mm_unpacklo_epi8(v, _mm_setzero_si128())
        }
    }

    #[inline(always)]
    pub fn u16x8_min(a: U16x8, b: U16x8) -> U16x8 {
        unsafe {
            let bias = _mm_set1_epi16(i16::MIN);
            let sa = _mm_xor_si128(a, bias);
            let sb = _mm_xor_si128(b, bias);
            _mm_xor_si128(_mm_min_epi16(sa, sb), bias)
        }
    }

    #[inline(always)]
    pub fn u16x8_eq(a: U16x8, b: U16x8) -> U16x8 {
        unsafe { _mm_cmpeq_epi16(a, b) }
    }

    #[inline(always)]
    pub fn u16x8_lt(a: U16x8, b: U16x8) -> U16x8 {
        unsafe {
            let bias = _mm_set1_epi16(i16::MIN);
            _mm_cmplt_epi16(_mm_xor_si128(a, bias), _mm_xor_si128(b, bias))
        }
    }

    #[inline(always)]
    pub fn u16x8_or(a: U16x8, b: U16x8) -> U16x8 {
        unsafe { _mm_or_si128(a, b) }
    }

    #[inline(always)]
    pub fn u16x8_and(a: U16x8, b: U16x8) -> U16x8 {
        unsafe { _mm_and_si128(a, b) }
    }

    #[inline(always)]
    pub fn u16x8_bitselect(mask: U16x8, if_true: U16x8, if_false: U16x8) -> U16x8 {
        unsafe {
            _mm_or_si128(
                _mm_and_si128(mask, if_true),
                _mm_andnot_si128(mask, if_false),
            )
        }
    }

    #[inline(always)]
    pub unsafe fn u16x8_store_low_bytes(out_ptr: *mut u8, v: U16x8) {
        unsafe {
            let packed = _mm_packus_epi16(v, v);
            _mm_storel_epi64(out_ptr as *mut __m128i, packed);
        }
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
#[allow(dead_code)]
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
    pub fn div(a: F32x4, b: F32x4) -> F32x4 {
        [a[0] / b[0], a[1] / b[1], a[2] / b[2], a[3] / b[3]]
    }
    #[inline(always)]
    pub fn min(a: F32x4, b: F32x4) -> F32x4 {
        [
            a[0].min(b[0]),
            a[1].min(b[1]),
            a[2].min(b[2]),
            a[3].min(b[3]),
        ]
    }
    #[inline(always)]
    pub fn max(a: F32x4, b: F32x4) -> F32x4 {
        [
            a[0].max(b[0]),
            a[1].max(b[1]),
            a[2].max(b[2]),
            a[3].max(b[3]),
        ]
    }
    #[inline(always)]
    pub fn bitmask(mask: F32x4) -> u8 {
        movemask4(mask)
    }
    #[inline(always)]
    pub fn and_not(keep: F32x4, clear_mask: F32x4) -> F32x4 {
        [
            f32::from_bits(keep[0].to_bits() & !clear_mask[0].to_bits()),
            f32::from_bits(keep[1].to_bits() & !clear_mask[1].to_bits()),
            f32::from_bits(keep[2].to_bits() & !clear_mask[2].to_bits()),
            f32::from_bits(keep[3].to_bits() & !clear_mask[3].to_bits()),
        ]
    }
    #[inline(always)]
    pub fn hsum(a: F32x4) -> f32 {
        (a[0] + a[1]) + (a[2] + a[3])
    }
    #[inline(always)]
    pub unsafe fn load_packed_xz(
        ptr: *const u32,
        inv_scale: F32x4,
        off_x: F32x4,
        off_z: F32x4,
    ) -> (F32x4, F32x4) {
        let mut x = [0.0f32; 4];
        let mut z = [0.0f32; 4];
        for i in 0..4 {
            let v = unsafe { *ptr.add(i) };
            x[i] = (v & 0xFFFF) as f32;
            z[i] = (v >> 16) as f32;
        }
        (add(mul(x, inv_scale), off_x), add(mul(z, inv_scale), off_z))
    }

    pub type U16x8 = [u16; 8];

    #[inline(always)]
    pub fn u16x8_splat(val: u16) -> U16x8 {
        [val; 8]
    }
    #[inline(always)]
    pub unsafe fn u16x8_load_unaligned(ptr: *const u16) -> U16x8 {
        let mut out = [0u16; 8];
        for (i, slot) in out.iter_mut().enumerate() {
            *slot = unsafe { *ptr.add(i) };
        }
        out
    }
    #[inline(always)]
    pub unsafe fn u16x8_load_u8_zero_ext(ptr: *const u8) -> U16x8 {
        let mut out = [0u16; 8];
        for (i, slot) in out.iter_mut().enumerate() {
            *slot = unsafe { *ptr.add(i) } as u16;
        }
        out
    }
    #[inline(always)]
    pub fn u16x8_min(a: U16x8, b: U16x8) -> U16x8 {
        let mut out = [0u16; 8];
        for i in 0..8 {
            out[i] = a[i].min(b[i]);
        }
        out
    }
    #[inline(always)]
    pub fn u16x8_eq(a: U16x8, b: U16x8) -> U16x8 {
        let mut out = [0u16; 8];
        for i in 0..8 {
            out[i] = if a[i] == b[i] { u16::MAX } else { 0 };
        }
        out
    }
    #[inline(always)]
    pub fn u16x8_lt(a: U16x8, b: U16x8) -> U16x8 {
        let mut out = [0u16; 8];
        for i in 0..8 {
            out[i] = if a[i] < b[i] { u16::MAX } else { 0 };
        }
        out
    }
    #[inline(always)]
    pub fn u16x8_or(a: U16x8, b: U16x8) -> U16x8 {
        let mut out = [0u16; 8];
        for i in 0..8 {
            out[i] = a[i] | b[i];
        }
        out
    }
    #[inline(always)]
    pub fn u16x8_and(a: U16x8, b: U16x8) -> U16x8 {
        let mut out = [0u16; 8];
        for i in 0..8 {
            out[i] = a[i] & b[i];
        }
        out
    }
    #[inline(always)]
    pub fn u16x8_bitselect(mask: U16x8, if_true: U16x8, if_false: U16x8) -> U16x8 {
        let mut out = [0u16; 8];
        for i in 0..8 {
            out[i] = if mask[i] != 0 {
                if_true[i]
            } else {
                if_false[i]
            };
        }
        out
    }
    #[inline(always)]
    pub unsafe fn u16x8_store_low_bytes(out_ptr: *mut u8, v: U16x8) {
        for (i, &val) in v.iter().enumerate() {
            unsafe {
                *out_ptr.add(i) = val as u8;
            }
        }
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
    step_tier_b_entities_inner(world, dt, true, None, None, false);
}

/// Integrates Tier-B AoSoA entities when navigation steering/avoidance drives `mask_tier_b_crowd`
/// velocities directly (disables the demo centripetal swirl on crowd entities while keeping
/// ballistic shard physics and strict IEEE-754 determinism identical).
#[inline(never)]
pub fn step_tier_b_nav_entities_simd(world: &mut AoSoAWorld, dt: f32) {
    step_tier_b_entities_inner(world, dt, false, None, None, false);
}

/// Integrates Tier-B `mask_tier_b_crowd` entities not already driven by `skip_mask` (such as
/// overflow drones exceeding `AiBudgetConfig::max_agents` under mobile presets) with optional
/// `NavGrid` wall-sliding & `t=0` depenetration, while also advancing `mask_tier_b_ballistic`.
#[inline(never)]
pub fn step_tier_b_nav_entities_filtered_simd(
    world: &mut AoSoAWorld,
    dt: f32,
    skip_mask: Option<&crate::hibitset::HiBitSet64>,
    nav_grid: Option<&crate::nav::grid::NavGrid>,
    use_xy: bool,
) {
    step_tier_b_entities_inner(world, dt, false, skip_mask, nav_grid, use_xy);
}

#[inline(always)]
fn step_tier_b_entities_inner(
    world: &mut AoSoAWorld,
    dt: f32,
    orbit_swirl: bool,
    skip_mask: Option<&crate::hibitset::HiBitSet64>,
    nav_grid: Option<&crate::nav::grid::NavGrid>,
    use_xy: bool,
) {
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
        .for_each_chunk4(|chunk_idx, mut lane_mask| {
            if chunk_idx >= WORLD_MAX_CHUNKS4 {
                return;
            }
            if let Some(sm) = skip_mask {
                lane_mask &= !sm.chunk_nibble(chunk_idx);
                if lane_mask == 0 {
                    return;
                }
            }
            let b = &mut bounds[chunk_idx];
            let t = &mut transforms[chunk_idx];
            let m = &mut motion[chunk_idx];

            if let Some(grid) = nav_grid {
                let w = grid.desc.w as usize;
                let mut lm_d = lane_mask;
                while lm_d != 0 {
                    let l = lm_d.trailing_zeros() as usize;
                    lm_d &= lm_d - 1;
                    let cur_z = if use_xy { b.curr_py[l] } else { b.curr_pz[l] };
                    let dep =
                        crate::ai::locomotion::depenetrate_from_nav_wall(grid, b.curr_px[l], cur_z);
                    if dep[0] != b.curr_px[l] || dep[1] != cur_z {
                        b.curr_px[l] = dep[0];
                        if use_xy {
                            b.curr_py[l] = dep[1];
                        } else {
                            b.curr_pz[l] = dep[1];
                        }
                    }
                    let _ = w;
                }
            }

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
            let (vx, vz) = if orbit_swirl {
                (
                    simd4::add(old_vx, simd4::mul(px, swirl_k)),
                    simd4::add(old_vz, simd4::mul(pz, swirl_k)),
                )
            } else {
                (old_vx, old_vz)
            };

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

            if let Some(grid) = nav_grid {
                let w = grid.desc.w as usize;
                let mut ox_arr = [0.0f32; 4];
                let mut oz_arr = [0.0f32; 4];
                simd4::store(&mut ox_arr, px);
                if use_xy {
                    simd4::store(&mut oz_arr, py);
                } else {
                    simd4::store(&mut oz_arr, pz);
                }
                let passable = |tx: f32, tz: f32| -> bool {
                    let Some((ix, iz)) = grid.world_to_cell_raw(tx, tz) else {
                        return false;
                    };
                    grid.cost[iz * w + ix] != gerry_abi::NAV_WALL
                };
                let mut lm_w = lane_mask;
                while lm_w != 0 {
                    let l = lm_w.trailing_zeros() as usize;
                    lm_w &= lm_w - 1;
                    let nx_l = b.curr_px[l];
                    let nz_l = if use_xy { b.curr_py[l] } else { b.curr_pz[l] };
                    if !passable(nx_l, nz_l) {
                        let ox_l = ox_arr[l];
                        let oz_l = oz_arr[l];
                        if passable(nx_l, oz_l) {
                            if use_xy {
                                b.curr_py[l] = oz_l;
                            } else {
                                b.curr_pz[l] = oz_l;
                            }
                        } else if passable(ox_l, nz_l) {
                            b.curr_px[l] = ox_l;
                        } else {
                            b.curr_px[l] = ox_l;
                            if use_xy {
                                b.curr_py[l] = oz_l;
                            } else {
                                b.curr_pz[l] = oz_l;
                            }
                        }
                    }
                }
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

/// Non-relaxed `#[inline(never)]` bridge helpers ensuring LLVM NEVER emits `0x105`/`0x106`
/// inside `gerry_polish` when compiling `cull_and_compact_visible_instances_inner`.
#[inline(never)]
fn bridge_opt_lod_active(polish: &PolishWorld) -> bool {
    polish.enabled && polish.cull_policy.per_entity_lod_enabled
}

#[inline(never)]
fn bridge_opt_begin_frame(polish: &mut PolishWorld, cam_pos: [f32; 3]) {
    polish.begin_frame(cam_pos);
}

#[inline(never)]
fn bridge_opt_classify_entity_sq(
    polish: &mut PolishWorld,
    entity_id: usize,
    base_bucket: u8,
    dist_sq: f32,
    hot_bound_radius: f32,
) -> u8 {
    polish.classify_entity_sq(entity_id, base_bucket, dist_sq, hot_bound_radius)
}

#[inline(never)]
fn bridge_opt_end_frame(polish: &mut PolishWorld) {
    polish.end_frame();
}

#[inline(never)]
fn bridge_opt_clear_bucket_tiers(polish: &mut PolishWorld) {
    polish.bucket_lod_tier.fill(255);
}

#[inline(never)]
fn bridge_opt_set_bucket_tier(polish: &mut PolishWorld, active_idx: usize, tier: u8) {
    if active_idx < RENDER_MAX_BUCKETS {
        polish.bucket_lod_tier[active_idx] = tier;
    }
}

#[inline(always)]
#[allow(clippy::too_many_arguments)]
fn compact_buckets_and_anim<const N: usize, const POLISH_LOD: bool>(
    world: &AoSoAWorld,
    counts: &[u32; N],
    cursors: &mut [u32; N],
    limits: &mut [u32; N],
    firsts: &mut [u32; N],
    clamped: &mut [u32; N],
    out_buckets: &mut [RenderBucketDescriptor; RENDER_MAX_BUCKETS],
    mut polish_opt: Option<&mut PolishWorld>,
    anim_opt: Option<&mut AnimWorld>,
    anim_header_opt: Option<&mut RenderAnimHeader>,
) -> (u32, usize, u32, u32) {
    if POLISH_LOD {
        if let Some(ref mut p) = polish_opt {
            bridge_opt_clear_bucket_tiers(p);
        }
    }

    let mut total_visible: u32 = 0;
    let mut active_buckets: usize = 0;

    for b_id in 0..N {
        let count = counts[b_id];
        if count == 0 {
            continue;
        }
        let room = (RENDER_MAX_INSTANCES as u32).saturating_sub(total_visible);
        let clamped_count = count.min(room);
        if clamped_count == 0 || active_buckets >= RENDER_MAX_BUCKETS {
            break;
        }
        let first = total_visible;
        cursors[b_id] = first;
        limits[b_id] = first + clamped_count;
        firsts[b_id] = first;
        clamped[b_id] = clamped_count;

        let cohort_idx = if POLISH_LOD { b_id / 3 } else { b_id };
        let archetype = world.cohorts[cohort_idx];
        let tier = if POLISH_LOD { (b_id % 3) as u8 } else { 0 };
        out_buckets[active_buckets] = RenderBucketDescriptor {
            bucket_id: cohort_idx as u16,
            lod_tier: tier,
            flags: 0,
            first_instance: first,
            instance_count: clamped_count,
            mesh_and_material: RenderBucketDescriptor::pack_mesh_and_material(
                archetype.mesh_id,
                archetype.material_id,
            ),
        };
        if POLISH_LOD {
            if let Some(ref mut p) = polish_opt {
                bridge_opt_set_bucket_tier(p, active_buckets, tier);
            }
        }
        active_buckets += 1;
        total_visible += clamped_count;
    }

    let (anim_first_instance, anim_instance_count) = if let Some(anim) = anim_opt.as_deref() {
        let (c_first, c_end) = if anim.anim_cohort_count > 0 {
            if POLISH_LOD {
                let f = (anim.anim_cohort_first as usize).saturating_mul(3).min(N);
                let e = f
                    .saturating_add((anim.anim_cohort_count as usize).saturating_mul(3))
                    .min(N);
                (f, e)
            } else {
                let f = (anim.anim_cohort_first as usize).min(N);
                let e = f.saturating_add(anim.anim_cohort_count as usize).min(N);
                (f, e)
            }
        } else {
            (0, N)
        };
        let mut first_anim = u32::MAX;
        let mut count_anim = 0u32;
        for b_id in c_first..c_end {
            if clamped[b_id] > 0 {
                if first_anim == u32::MAX {
                    first_anim = firsts[b_id];
                }
                count_anim = count_anim.saturating_add(clamped[b_id]);
            }
        }
        if first_anim == u32::MAX {
            (0, 0)
        } else {
            (first_anim, count_anim.min(RENDER_ANIM_MAX_INSTANCES as u32))
        }
    } else {
        (0, 0)
    };

    if let (Some(anim), Some(hdr)) = (anim_opt, anim_header_opt) {
        anim.write_header(hdr, anim_first_instance, anim_instance_count);
    }

    (
        total_visible,
        active_buckets,
        anim_first_instance,
        anim_instance_count,
    )
}

struct PolishCompactScratch<'a, const N: usize> {
    counts: &'a mut [u32; N],
    cursors: &'a mut [u32; N],
    limits: &'a mut [u32; N],
    firsts: &'a mut [u32; N],
    clamped: &'a mut [u32; N],
}

#[inline(always)]
#[allow(clippy::too_many_arguments)]
fn scatter_chunk4_visible_lanes<const N: usize, const POLISH_LOD: bool>(
    records4: &[RenderInstanceRecord; 4],
    base_entity: usize,
    mut vis_mask: u8,
    packed_lods: u8,
    chunk_has_hero: bool,
    promoted_ids: &[u32; RENDER_HERO_MAX_COUNT],
    promoted_count: usize,
    safe_alpha: f32,
    anim_first_instance: u32,
    anim_instance_count: u32,
    entity_bucket: &[u8; WORLD_MAX_ENTITIES],
    pose_epochs: &[u16; WORLD_MAX_ENTITIES],
    bucket_cursors: &mut [u32; N],
    bucket_limits: &[u32; N],
    out_instances: &mut [RenderInstanceRecord; RENDER_MAX_INSTANCES],
    entity_meta_out: &mut Option<&mut [u32; RENDER_MAX_INSTANCES]>,
    anim_mut: &mut Option<&mut AnimWorld>,
) {
    while vis_mask != 0 {
        let lane = vis_mask.trailing_zeros() as usize;
        vis_mask &= vis_mask - 1;
        let entity_idx = (base_entity + lane) as u32;

        if chunk_has_hero {
            let mut is_promoted = false;
            for &hid in &promoted_ids[..promoted_count] {
                if hid == entity_idx {
                    is_promoted = true;
                    break;
                }
            }
            if is_promoted {
                continue;
            }
        }

        let base_b = (entity_bucket[base_entity + lane] as usize) & (WORLD_COHORT_BUCKETS - 1);
        let lod = ((packed_lods >> (lane * 2)) & 3) as usize;
        let b_id = if POLISH_LOD {
            (base_b * 3 + lod.min(2)).min(N - 1)
        } else {
            (base_b + lod).min(N - 1)
        };
        let dst = bucket_cursors[b_id];
        if dst < bucket_limits[b_id] {
            out_instances[dst as usize] = records4[lane];
            if let Some(meta_out) = entity_meta_out.as_deref_mut() {
                meta_out[dst as usize] =
                    pack_render_entity_meta(entity_idx, pose_epochs[entity_idx as usize]);
            }
            if let Some(anim) = anim_mut.as_deref_mut() {
                if dst >= anim_first_instance {
                    let anim_slot = (dst - anim_first_instance) as usize;
                    if anim_slot < anim_instance_count as usize {
                        anim.records[anim_slot] = anim.encode_record(entity_idx, safe_alpha);
                    }
                }
            }
            bucket_cursors[b_id] = dst + 1;
        }
    }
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
    // `gerry_sim_relaxed.wasm` only after runtime `supportsWasmRelaxedSimd()` validation.
    // All other targets / baseline `simd128` execute strictly standard SIMD instructions.
    unsafe {
        cull_and_compact_visible_instances_inner(
            world,
            &world.pose_epoch,
            frustum,
            interp_alpha,
            [0.0; 3],
            arena,
            out_instances,
            out_buckets,
            None,
            None,
            None,
            None,
            None,
        )
    }
}

/// Culls and compacts visible instances AND scatters parallel `RenderAnimRecord` + `RenderHeroTable` streams.
#[allow(clippy::too_many_arguments)]
pub fn cull_and_compact_visible_instances_with_anim(
    world: &AoSoAWorld,
    frustum: &FrustumPlanes,
    interp_alpha: f32,
    camera_pos: [f32; 3],
    arena: &mut FrameBumpArena,
    out_instances: &mut [RenderInstanceRecord; RENDER_MAX_INSTANCES],
    out_buckets: &mut [RenderBucketDescriptor; RENDER_MAX_BUCKETS],
    anim: Option<&mut AnimWorld>,
    anim_header: Option<&mut RenderAnimHeader>,
    entities: Option<&EntityRegistry>,
) -> (u32, u32) {
    unsafe {
        cull_and_compact_visible_instances_inner(
            world,
            &world.pose_epoch,
            frustum,
            interp_alpha,
            camera_pos,
            arena,
            out_instances,
            out_buckets,
            None,
            anim,
            anim_header,
            entities,
            None,
        )
    }
}

/// Culls and compacts visible instances AND scatters `RenderAnimRecord`, `RenderHeroTable`,
/// and packed `(entity_index, pose_epoch)` metadata (`FEATURE_RENDER_ENTITY_META`).
#[allow(clippy::too_many_arguments)]
pub fn cull_and_compact_visible_instances_with_anim_and_meta(
    world: &AoSoAWorld,
    frustum: &FrustumPlanes,
    interp_alpha: f32,
    camera_pos: [f32; 3],
    arena: &mut FrameBumpArena,
    out_instances: &mut [RenderInstanceRecord; RENDER_MAX_INSTANCES],
    out_buckets: &mut [RenderBucketDescriptor; RENDER_MAX_BUCKETS],
    out_entity_meta: Option<&mut [u32; RENDER_MAX_INSTANCES]>,
    anim: Option<&mut AnimWorld>,
    anim_header: Option<&mut RenderAnimHeader>,
    entities: Option<&EntityRegistry>,
) -> (u32, u32) {
    unsafe {
        cull_and_compact_visible_instances_inner(
            world,
            &world.pose_epoch,
            frustum,
            interp_alpha,
            camera_pos,
            arena,
            out_instances,
            out_buckets,
            out_entity_meta,
            anim,
            anim_header,
            entities,
            None,
        )
    }
}

/// Culls and compacts visible instances with `AnimWorld`, `FEATURE_RENDER_ENTITY_META`, and
/// optional `PolishWorld` SSE LOD + sub-pixel culling.
#[allow(clippy::too_many_arguments)]
pub(crate) fn cull_and_compact_visible_instances_full(
    world: &AoSoAWorld,
    frustum: &FrustumPlanes,
    interp_alpha: f32,
    camera_pos: [f32; 3],
    arena: &mut FrameBumpArena,
    out_instances: &mut [RenderInstanceRecord; RENDER_MAX_INSTANCES],
    out_buckets: &mut [RenderBucketDescriptor; RENDER_MAX_BUCKETS],
    out_entity_meta: Option<&mut [u32; RENDER_MAX_INSTANCES]>,
    anim: Option<&mut AnimWorld>,
    anim_header: Option<&mut RenderAnimHeader>,
    entities: Option<&EntityRegistry>,
    polish: Option<&mut PolishWorld>,
) -> (u32, u32) {
    unsafe {
        cull_and_compact_visible_instances_inner(
            world,
            &world.pose_epoch,
            frustum,
            interp_alpha,
            camera_pos,
            arena,
            out_instances,
            out_buckets,
            out_entity_meta,
            anim,
            anim_header,
            entities,
            polish,
        )
    }
}

#[cfg_attr(
    all(target_arch = "wasm32", feature = "relaxed-simd"),
    target_feature(enable = "relaxed-simd")
)]
#[inline(never)]
#[allow(clippy::too_many_arguments)]
unsafe fn cull_and_compact_visible_instances_inner(
    world: &AoSoAWorld,
    pose_epochs: &[u16; WORLD_MAX_ENTITIES],
    frustum: &FrustumPlanes,
    interp_alpha: f32,
    camera_pos: [f32; 3],
    arena: &mut FrameBumpArena,
    out_instances: &mut [RenderInstanceRecord; RENDER_MAX_INSTANCES],
    out_buckets: &mut [RenderBucketDescriptor; RENDER_MAX_BUCKETS],
    mut entity_meta_out: Option<&mut [u32; RENDER_MAX_INSTANCES]>,
    mut anim_opt: Option<&mut AnimWorld>,
    anim_header_opt: Option<&mut RenderAnimHeader>,
    entities: Option<&EntityRegistry>,
    mut polish_opt: Option<&mut PolishWorld>,
) -> (u32, u32) {
    const MAX_COMPACT_BUCKETS: usize = WORLD_COHORT_BUCKETS * 3;
    const _: () = assert!(MAX_COMPACT_BUCKETS <= RENDER_MAX_BUCKETS);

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

    let is_horde_anim = anim_opt.as_ref().is_some_and(|a| a.anim_cohort_count > 0);
    let use_polish_lod = !is_horde_anim
        && match polish_opt {
            Some(ref p) => bridge_opt_lod_active(p),
            None => false,
        };

    if !use_polish_lod {
        if let Some(ref mut p) = polish_opt {
            bridge_opt_clear_bucket_tiers(p);
        }
    }

    let scratch_u32_len = if use_polish_lod {
        MAX_COMPACT_BUCKETS * 5
    } else {
        0
    };
    let Some((mut visible_chunks, polish_scratch)) = arena
        .alloc_cursor_and_zeroed_scratch::<VisibleChunkEntry>(WORLD_MAX_CHUNKS4, scratch_u32_len)
    else {
        if use_polish_lod {
            if let Some(p) = polish_opt {
                bridge_opt_clear_bucket_tiers(p);
            }
        }
        return (0, 0);
    };

    let mut stack_counts = [0u32; WORLD_COHORT_BUCKETS];
    let mut polish_compact: Option<PolishCompactScratch<'_, MAX_COMPACT_BUCKETS>> =
        if use_polish_lod && polish_scratch.len() == MAX_COMPACT_BUCKETS * 5 {
            let (c, r1) = polish_scratch.split_at_mut(MAX_COMPACT_BUCKETS);
            let (cur, r2) = r1.split_at_mut(MAX_COMPACT_BUCKETS);
            let (lim, r3) = r2.split_at_mut(MAX_COMPACT_BUCKETS);
            let (fir, clm) = r3.split_at_mut(MAX_COMPACT_BUCKETS);
            if let (Ok(counts), Ok(cursors), Ok(limits), Ok(firsts), Ok(clamped)) = (
                c.try_into(),
                cur.try_into(),
                lim.try_into(),
                fir.try_into(),
                clm.try_into(),
            ) {
                Some(PolishCompactScratch {
                    counts,
                    cursors,
                    limits,
                    firsts,
                    clamped,
                })
            } else {
                None
            }
        } else {
            None
        };

    let bounds = &world.bounds;
    let entity_bucket = &world.entity_bucket;
    let has_lod = !world.mask_lod_crowd.is_empty();
    let has_hero = anim_opt
        .as_ref()
        .is_some_and(|a| !a.mask_hero_eligible.is_empty());

    let [lod_t1_sq, lod_t2_sq] = anim_opt
        .as_ref()
        .map_or(crate::anim::DEFAULT_LOD_DIST_SQ, |a| {
            a.lod_dist_sq_thresholds
        });
    let cam_x_v = simd4::splat(camera_pos[0]);
    let cam_y_v = simd4::splat(camera_pos[1]);
    let cam_z_v = simd4::splat(camera_pos[2]);

    let mut top_heroes = [HeroCandidate::EMPTY; RENDER_HERO_MAX_COUNT];
    let mut top_hero_len: usize = 0;
    let mut worst_hero_idx: usize = 0;

    // PASS 1: Scan ONLY Hot Stream A (`SpatialBoundsChunk4`, 64 B / 4 entities).
    if !has_lod && !has_hero && !use_polish_lod {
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
                        let b_id = (entity_bucket[base_entity + lane] as usize)
                            & (WORLD_COHORT_BUCKETS - 1);
                        stack_counts[b_id] += 1;
                    }
                }
            });
    } else {
        if use_polish_lod {
            if let Some(ref mut p) = polish_opt {
                bridge_opt_begin_frame(p, camera_pos);
            }
        }
        let anim_ref = anim_opt.as_deref();
        world
            .mask_renderable
            .for_each_chunk4(|chunk_idx, active_lane_mask| {
                if chunk_idx >= WORLD_MAX_CHUNKS4 {
                    return;
                }
                let bounds_chunk = &bounds[chunk_idx];
                let frustum_mask =
                    test_chunk4_frustum_simd(bounds_chunk, &p_nx, &p_ny, &p_nz, &p_d);
                let vis_mask = frustum_mask & active_lane_mask;
                if vis_mask == 0 {
                    return;
                }

                let lod_mask = if !use_polish_lod && has_lod {
                    world.mask_lod_crowd.chunk4_lane_mask(chunk_idx) & vis_mask
                } else {
                    0
                };
                let hero_mask = if let Some(a) = anim_ref {
                    a.mask_hero_eligible.chunk4_lane_mask(chunk_idx) & vis_mask
                } else {
                    0
                };

                let mut dist_sq_4 = [0.0f32; 4];
                if use_polish_lod || (lod_mask | hero_mask) != 0 {
                    let dx = simd4::sub(simd4::load(&bounds_chunk.curr_px), cam_x_v);
                    let dy = simd4::sub(simd4::load(&bounds_chunk.curr_py), cam_y_v);
                    let dz = simd4::sub(simd4::load(&bounds_chunk.curr_pz), cam_z_v);
                    let d2 = simd4::add(
                        simd4::add(simd4::mul(dx, dx), simd4::mul(dy, dy)),
                        simd4::mul(dz, dz),
                    );
                    simd4::store(&mut dist_sq_4, d2);
                }

                let mut out_vis_mask = vis_mask;
                let mut packed_lods: u8 = 0;
                let base_entity = chunk_idx << 2;
                let mut m = vis_mask;
                while m != 0 {
                    let lane = m.trailing_zeros() as usize;
                    m &= m - 1;
                    let lane_bit = 1u8 << lane;
                    let entity_id = (base_entity + lane) as u32;
                    let base_b =
                        (entity_bucket[base_entity + lane] as usize) & (WORLD_COHORT_BUCKETS - 1);

                    let eff_b = if use_polish_lod {
                        let hot_radius = bounds_chunk.bound_radius_padded[lane].max(0.0);
                        let tier = if let Some(ref mut p) = polish_opt {
                            bridge_opt_classify_entity_sq(
                                p,
                                entity_id as usize,
                                base_b as u8,
                                dist_sq_4[lane],
                                hot_radius,
                            )
                        } else {
                            0
                        };
                        if tier >= LOD_TIER_CULLED {
                            out_vis_mask &= !lane_bit;
                            continue;
                        }
                        packed_lods |= (tier & 3) << (lane * 2);
                        base_b * 3 + (tier as usize)
                    } else {
                        let lod = if (lod_mask & lane_bit) != 0 {
                            let d2 = dist_sq_4[lane];
                            let l = if d2 < lod_t1_sq {
                                0u8
                            } else if d2 < lod_t2_sq {
                                1u8
                            } else {
                                2u8
                            };
                            packed_lods |= l << (lane * 2);
                            l as usize
                        } else {
                            0
                        };
                        (base_b + lod).min(WORLD_COHORT_BUCKETS - 1)
                    };

                    if (hero_mask & lane_bit) != 0 {
                        let cand = HeroCandidate {
                            dist_sq: dist_sq_4[lane],
                            entity_id,
                            eff_bucket: eff_b as u8,
                        };
                        if top_hero_len < RENDER_HERO_MAX_COUNT {
                            top_heroes[top_hero_len] = cand;
                            if top_hero_len == 0
                                || hero_is_better(&top_heroes[worst_hero_idx], &cand)
                            {
                                worst_hero_idx = top_hero_len;
                            }
                            top_hero_len += 1;
                        } else if hero_is_better(&cand, &top_heroes[worst_hero_idx]) {
                            let evicted = top_heroes[worst_hero_idx];
                            let ev_idx = evicted.eff_bucket as usize;
                            if let Some(ref mut pc) = polish_compact {
                                pc.counts[ev_idx.min(MAX_COMPACT_BUCKETS - 1)] += 1;
                            } else {
                                stack_counts[ev_idx & (WORLD_COHORT_BUCKETS - 1)] += 1;
                            }
                            top_heroes[worst_hero_idx] = cand;
                            worst_hero_idx = 0;
                            for k in 1..RENDER_HERO_MAX_COUNT {
                                if hero_is_better(&top_heroes[worst_hero_idx], &top_heroes[k]) {
                                    worst_hero_idx = k;
                                }
                            }
                        } else if let Some(ref mut pc) = polish_compact {
                            pc.counts[eff_b.min(MAX_COMPACT_BUCKETS - 1)] += 1;
                        } else {
                            stack_counts[eff_b & (WORLD_COHORT_BUCKETS - 1)] += 1;
                        }
                    } else if let Some(ref mut pc) = polish_compact {
                        pc.counts[eff_b.min(MAX_COMPACT_BUCKETS - 1)] += 1;
                    } else {
                        stack_counts[eff_b & (WORLD_COHORT_BUCKETS - 1)] += 1;
                    }
                }

                if out_vis_mask != 0 {
                    let _ = visible_chunks.push(VisibleChunkEntry {
                        chunk_idx: chunk_idx as u16,
                        vis_mask: out_vis_mask,
                        _pad: packed_lods,
                    });
                }
            });
        if use_polish_lod {
            if let Some(ref mut p) = polish_opt {
                bridge_opt_end_frame(p);
            }
        }
    }

    let safe_alpha = if interp_alpha.is_finite() {
        interp_alpha.clamp(0.0, 1.0)
    } else {
        0.0
    };

    let mut promoted_ids = [u32::MAX; RENDER_HERO_MAX_COUNT];
    let promoted_count = if let Some(anim) = anim_opt.as_deref_mut() {
        sort_and_publish_heroes(
            world,
            anim,
            entities,
            &mut top_heroes,
            top_hero_len,
            safe_alpha,
            &mut promoted_ids,
        )
    } else {
        0
    };

    // Prefix sum across active buckets (`32` legacy stack or `96` Polish arena),
    // clamping gracefully to `RENDER_MAX_INSTANCES`.
    let mut stack_cursors = [0u32; WORLD_COHORT_BUCKETS];
    let mut stack_limits = [0u32; WORLD_COHORT_BUCKETS];
    let mut stack_firsts = [0u32; WORLD_COHORT_BUCKETS];
    let mut stack_clamped = [0u32; WORLD_COHORT_BUCKETS];

    let (total_visible, active_buckets, anim_first_instance, anim_instance_count) =
        if let (true, Some(pc)) = (use_polish_lod, polish_compact.as_mut()) {
            compact_buckets_and_anim::<MAX_COMPACT_BUCKETS, true>(
                world,
                pc.counts,
                pc.cursors,
                pc.limits,
                pc.firsts,
                pc.clamped,
                out_buckets,
                polish_opt,
                anim_opt.as_deref_mut(),
                anim_header_opt,
            )
        } else {
            compact_buckets_and_anim::<WORLD_COHORT_BUCKETS, false>(
                world,
                &stack_counts,
                &mut stack_cursors,
                &mut stack_limits,
                &mut stack_firsts,
                &mut stack_clamped,
                out_buckets,
                polish_opt,
                anim_opt.as_deref_mut(),
                anim_header_opt,
            )
        };

    if total_visible == 0 {
        return (0, 0);
    }

    // PASS 2: Lazy fetch of `KinematicsTransformChunk4` ONLY for surviving visible chunks,
    // SIMD `lerp` + shortest-path `nlerp` + 4x4 transpose + scatter into contiguous bucket slices!
    let alpha_v = simd4::splat(safe_alpha);
    let transforms = &world.transforms;
    let mut anim_mut = anim_opt;

    for entry in visible_chunks.as_slice() {
        let chunk_idx = entry.chunk_idx as usize;
        let records4 = interpolate_and_transpose_chunk4_simd(
            &bounds[chunk_idx],
            &transforms[chunk_idx],
            alpha_v,
        );
        let base_entity = chunk_idx << 2;
        let chunk_has_hero = promoted_count > 0
            && anim_mut
                .as_deref()
                .is_some_and(|a| a.mask_hero_eligible.chunk4_lane_mask(chunk_idx) != 0);

        if let (true, Some(pc)) = (use_polish_lod, polish_compact.as_mut()) {
            scatter_chunk4_visible_lanes::<MAX_COMPACT_BUCKETS, true>(
                &records4,
                base_entity,
                entry.vis_mask,
                entry._pad,
                chunk_has_hero,
                &promoted_ids,
                promoted_count,
                safe_alpha,
                anim_first_instance,
                anim_instance_count,
                entity_bucket,
                pose_epochs,
                pc.cursors,
                pc.limits,
                out_instances,
                &mut entity_meta_out,
                &mut anim_mut,
            );
        } else {
            scatter_chunk4_visible_lanes::<WORLD_COHORT_BUCKETS, false>(
                &records4,
                base_entity,
                entry.vis_mask,
                entry._pad,
                chunk_has_hero,
                &promoted_ids,
                promoted_count,
                safe_alpha,
                anim_first_instance,
                anim_instance_count,
                entity_bucket,
                pose_epochs,
                &mut stack_cursors,
                &stack_limits,
                out_instances,
                &mut entity_meta_out,
                &mut anim_mut,
            );
        }
    }

    (total_visible, active_buckets as u32)
}

/// Deterministic strict-IEEE 4-wide SIMD animation phase stepper (`#[inline(never)]`, ZERO FMA).
/// Advances active `AnimChunk4` slots in `anim`, wraps looping clips `[0, 1)`, clamps non-looping
/// clips to [`VAT_MAX_PHASE_F32`], and emits [`GAME_EVENT_ANIM_CLIP_MARKER`] for one-shot
/// completions and event-enabled clip marker crossings.
#[inline(never)]
pub fn step_anim_phase_simd(
    anim: &mut AnimWorld,
    dt: f32,
    tick: u32,
    mut out_events: Option<&mut GameEventBuffer>,
) {
    if !dt.is_finite() || dt <= 0.0 {
        return;
    }
    let dt_v = simd4::splat(dt);
    let zero_v = simd4::splat(0.0);
    let one_v = simd4::splat(1.0);
    let max_phase_v = simd4::splat(VAT_MAX_PHASE_F32);

    let anim_base_ent = anim.anim_chunk_base.saturating_mul(4);
    let active_mask_chunks = &anim.mask_anim_active;
    let marker_phases = &anim.clip_marker_phase;
    let marker_ids = &anim.clip_marker_id;

    // Collect chunk indices first using active HiBitSet words without borrowing `anim.chunks`.
    let anim_chunks = &mut anim.chunks;
    active_mask_chunks.for_each_chunk4(|chunk_idx, lane_mask| {
        if chunk_idx >= crate::anim::ANIM_MAX_CHUNKS4 {
            return;
        }
        let ch = &mut anim_chunks[chunk_idx];

        let mut play_bits = 0u8;
        let mut loop_bits = 0u8;
        for (l, &flags) in ch.flags.iter().enumerate() {
            if (lane_mask & (1 << l)) != 0 && (flags & ANIM_FLAG_PLAYING) != 0 {
                play_bits |= 1 << l;
                if (flags & ANIM_FLAG_LOOP) != 0 {
                    loop_bits |= 1 << l;
                }
            }
        }
        if play_bits == 0 {
            return;
        }

        let prev = simd4::load(&ch.phase_curr);
        let rate = simd4::max(simd4::load(&ch.rate), zero_v);
        let play_m = simd4::lane_mask4(play_bits);
        let loop_m = simd4::lane_mask4(loop_bits);

        let next_raw = simd4::add(prev, simd4::mul(rate, dt_v));
        let ge1 = simd4::cmp_ge_mask(next_raw, one_v);

        // Looping wrap modulo 1.0 (handles rates cleanly up to 2.0 cycles/tick without scalar division).
        let wrap1 = simd4::sub(next_raw, one_v);
        let ge1_b = simd4::cmp_ge_mask(wrap1, one_v);
        let wrap2 = simd4::blend_mask(ge1_b, simd4::sub(wrap1, one_v), wrap1);
        let looped = simd4::min(
            simd4::max(simd4::blend_mask(ge1, wrap2, next_raw), zero_v),
            max_phase_v,
        );

        // Non-looping clamp to `VAT_MAX_PHASE_F32`.
        let clamped = simd4::min(simd4::max(next_raw, zero_v), max_phase_v);
        let computed = simd4::blend_mask(loop_m, looped, clamped);
        let final_curr = simd4::blend_mask(play_m, computed, prev);

        simd4::store(&mut ch.phase_prev, prev);
        simd4::store(&mut ch.phase_curr, final_curr);

        // Detect one-shot finish (`playing & !looping & ge1`) and hero/marked clip events.
        let one_shot_finish_mask =
            simd4::movemask4(simd4::bit_and(simd4::and_not(play_m, loop_m), ge1)) & play_bits;
        let wrap_mask = simd4::movemask4(simd4::bit_and(loop_m, ge1)) & play_bits;

        let mut pm = play_bits;
        while pm != 0 {
            let l = pm.trailing_zeros() as usize;
            pm &= pm - 1;
            let l_bit = 1u8 << l;
            let clip = ch.clip_a[l];
            let ent_idx = anim_base_ent + ((chunk_idx as u32) << 2) + (l as u32);
            let p_old = ch.phase_prev[l];
            let p_new = ch.phase_curr[l];

            if (one_shot_finish_mask & l_bit) != 0 && (ch.flags[l] & ANIM_FLAG_FINISHED) == 0 {
                ch.flags[l] |= ANIM_FLAG_FINISHED;
                if let Some(buf) = out_events.as_deref_mut() {
                    crate::anim::push_game_event(
                        buf,
                        GameEvent {
                            kind: GAME_EVENT_ANIM_CLIP_MARKER,
                            flags: 1, // ClipFinished
                            aux16: clip as u16,
                            a: ent_idx,
                            b: clip as u32,
                            pos: [0.0; 3],
                            magnitude: p_new,
                            tick,
                        },
                    );
                }
            }

            if (ch.flags[l] & ANIM_FLAG_EMIT_EVENTS) != 0 {
                let mp = marker_phases[clip as usize];
                if (0.0..1.0).contains(&mp) {
                    let wrapped = (wrap_mask & l_bit) != 0;
                    let crossed = if wrapped {
                        p_old < mp || p_new >= mp
                    } else {
                        p_old < mp && p_new >= mp
                    };
                    if crossed {
                        if let Some(buf) = out_events.as_deref_mut() {
                            crate::anim::push_game_event(
                                buf,
                                GameEvent {
                                    kind: GAME_EVENT_ANIM_CLIP_MARKER,
                                    flags: 2, // MarkerHit
                                    aux16: clip as u16,
                                    a: ent_idx,
                                    b: marker_ids[clip as usize] as u32,
                                    pos: [0.0; 3],
                                    magnitude: p_new,
                                    tick,
                                },
                            );
                        }
                    }
                }
            }
        }
    });
}

// ============================================================================
// 3. DETERMINISTIC IEEE-754 NAVIGATION SIMD128 KERNELS (0 relaxed-simd!)
// ============================================================================

/// Selects up to `max_agents` near-field crowd agents within `radius_sq` of `focus` using
/// strict IEEE-754 `simd4` comparisons and `bitmask`, storing packed `(chunk_idx | mask << 16)`
/// entries in `out_near`. Returns `(chunks_written, selected_agents)`.
#[inline(never)]
#[allow(clippy::too_many_arguments)]
pub fn nav_select_near_simd(
    world: &AoSoAWorld,
    agents: &[NavChunk4; WORLD_MAX_CHUNKS4],
    focus: [f32; 2],
    radius_sq: f32,
    ground_axes: [usize; 2],
    max_agents: usize,
    out_near: &mut [u32],
) -> (usize, u32) {
    if max_agents == 0 || out_near.is_empty() || !radius_sq.is_finite() || radius_sq <= 0.0 {
        return (0, 0);
    }
    let fx = simd4::splat(focus[0]);
    let fz = simd4::splat(focus[1]);
    let r2v = simd4::splat(radius_sq);
    let use_xy = ground_axes[1] == 1;
    let bounds = &world.bounds;

    let mut chunk_count = 0usize;
    let mut total_agents = 0usize;

    world
        .mask_tier_b_crowd
        .for_each_chunk4(|chunk_idx, active_mask| {
            if chunk_idx >= WORLD_MAX_CHUNKS4
                || chunk_count >= out_near.len()
                || total_agents >= max_agents
            {
                return;
            }
            let enabled = agents[chunk_idx].enabled_mask() & active_mask;
            if enabled == 0 {
                return;
            }
            let b = &bounds[chunk_idx];
            let px = simd4::load(&b.curr_px);
            let pz = if use_xy {
                simd4::load(&b.curr_py)
            } else {
                simd4::load(&b.curr_pz)
            };
            let dx = simd4::sub(px, fx);
            let dz = simd4::sub(pz, fz);
            let d2 = simd4::add(simd4::mul(dx, dx), simd4::mul(dz, dz));
            let mut mk = simd4::bitmask(simd4::cmp_lt_mask(d2, r2v)) & enabled;
            if mk == 0 {
                return;
            }
            let pop = mk.count_ones() as usize;
            if total_agents + pop > max_agents {
                let mut trimmed = 0u8;
                let mut rem = max_agents - total_agents;
                let mut m = mk;
                while m != 0 && rem > 0 {
                    let l = m.trailing_zeros();
                    m &= m - 1;
                    trimmed |= 1u8 << l;
                    rem -= 1;
                }
                mk = trimmed;
            }
            if mk != 0 {
                out_near[chunk_count] = (chunk_idx as u32) | ((mk as u32) << 16);
                chunk_count += 1;
                total_agents += mk.count_ones() as usize;
            }
        });

    (chunk_count, total_agents as u32)
}

/// Lane-staggered scalar flow sampling & velocity steering (`1` lane of `4` per tick, 15 Hz),
/// including wall-penetration velocity guard and subnormal flush (`|v| < 1e-4 => 0.0`).
#[inline(never)]
#[allow(clippy::too_many_arguments)]
pub fn nav_sample_steer_simd(
    world: &mut AoSoAWorld,
    agents: &[NavChunk4; WORLD_MAX_CHUNKS4],
    cost: &[u8],
    flow_slots: &[&[u8]; gerry_abi::NAV_MAX_SLOTS],
    goal_centers: &[[f32; 2]; gerry_abi::NAV_MAX_SLOTS],
    lut_x: &[f32; 16],
    lut_z: &[f32; 16],
    origin: [f32; 2],
    inv_cell: f32,
    w: usize,
    h: usize,
    ground_axes: [usize; 2],
    tick: u32,
    dt_step: f32,
    dt4: f32,
    steer_gain: f32,
) -> u32 {
    if w < 3 || h < 3 || !inv_cell.is_finite() || inv_cell <= 0.0 || dt4 <= 0.0 {
        return 0;
    }
    let lane = (tick & 3) as usize;
    let k = (steer_gain * dt4).clamp(0.0, 1.0);
    let max_x_f = (w - 2) as f32;
    let max_z_f = (h - 2) as f32;
    let max_x_i = (w - 2) as i32;
    let max_z_i = (h - 2) as i32;
    let use_xy = ground_axes[1] == 1;
    let ox = origin[0];
    let oz = origin[1];

    let bounds = &world.bounds;
    let motion = &mut world.motion;
    let mut updated = 0u32;

    world
        .mask_tier_b_crowd
        .for_each_chunk4(|chunk_idx, lane_mask| {
            if chunk_idx >= WORLD_MAX_CHUNKS4 {
                return;
            }
            if ((lane_mask >> lane) & 1) == 0 {
                return;
            }
            let nav_agent = &agents[chunk_idx];
            if !nav_agent.is_enabled(lane) {
                return;
            }
            let b = &bounds[chunk_idx];
            let x = b.curr_px[lane];
            let z = if use_xy {
                b.curr_py[lane]
            } else {
                b.curr_pz[lane]
            };
            if !x.is_finite() || !z.is_finite() {
                return;
            }

            // Clamp in float domain BEFORE float->int truncation for cross-ISA determinism!
            let fx = ((x - ox) * inv_cell).clamp(1.0, max_x_f);
            let fz = ((z - oz) * inv_cell).clamp(1.0, max_z_f);
            let ix = (fx as i32).clamp(1, max_x_i) as usize;
            let iz = (fz as i32).clamp(1, max_z_i) as usize;
            let cell = iz * w + ix;

            let slot = nav_agent.slot(lane);
            let f = flow_slots[slot][cell];
            let (dx, dz) = if f < 8 {
                (lut_x[f as usize], lut_z[f as usize])
            } else {
                let goal = goal_centers[slot];
                let gx = goal[0] - x;
                let gz = goal[1] - z;
                let d2 = gx * gx + gz * gz;
                if f == gerry_abi::NAV_AT_GOAL && d2 <= 0.0625 {
                    (0.0, 0.0)
                } else if d2 > 1.0e-8 {
                    let inv = 1.0 / d2.sqrt();
                    (gx * inv, gz * inv)
                } else {
                    (0.0, 0.0)
                }
            };

            let spd = nav_agent.speed(lane);
            let m = &mut motion[chunk_idx];
            let old_vx = m.vel_x[lane];
            let old_vz = if use_xy { m.vel_y[lane] } else { m.vel_z[lane] };

            let mut nvx = old_vx + (dx * spd - old_vx) * k;
            let mut nvz = old_vz + (dz * spd - old_vz) * k;

            // Deterministic denormal flush (`|v| < 1e-4 => 0.0`)
            if nvx.abs() < 1.0e-4 {
                nvx = 0.0;
            }
            if nvz.abs() < 1.0e-4 {
                nvz = 0.0;
            }

            // Wall penetration guard along predicted next tick step
            let pred_x = x + nvx * dt_step;
            let pred_z = z + nvz * dt_step;
            let nix = (((pred_x - ox) * inv_cell).clamp(0.0, (w - 1) as f32) as i32)
                .clamp(0, (w - 1) as i32) as usize;
            let niz = (((pred_z - oz) * inv_cell).clamp(0.0, (h - 1) as f32) as i32)
                .clamp(0, (h - 1) as i32) as usize;
            let next_cell = niz * w + nix;
            if cost[next_cell] == gerry_abi::NAV_WALL {
                let block_x = cost[iz * w + nix] == gerry_abi::NAV_WALL;
                let block_z = cost[niz * w + ix] == gerry_abi::NAV_WALL;
                if block_x {
                    nvx = 0.0;
                }
                if block_z {
                    nvz = 0.0;
                }
                if !block_x && !block_z {
                    nvx = 0.0;
                    nvz = 0.0;
                }
            }

            m.vel_x[lane] = nvx;
            if use_xy {
                m.vel_y[lane] = nvz;
            } else {
                m.vel_z[lane] = nvz;
            }
            updated += 1;
        });

    updated
}

/// Evaluates Millington inverse-square-law local separation in 4-wide SIMD *over neighbors*
/// for near-field agents on active lane `(tick & 3)` (15 Hz per agent), bounded by `k_cand`.
/// Uses strictly IEEE-754 `simd4` ops (`0` relaxed-simd!) and fixed reduction order `(l0+l1)+(l2+l3)`.
///
/// # Safety / Preconditions
/// `sorted_pos` MUST have at least 4 padding elements beyond the max `e0` stored in `cell_start`.
#[inline(never)]
#[allow(clippy::too_many_arguments)]
pub fn nav_separation_simd(
    world: &mut AoSoAWorld,
    near: &[u32],
    sorted_pos: &[u32],
    cell_start: &[u16],
    tick: u32,
    dt4: f32,
    ground_axes: [usize; 2],
    win_ox: f32,
    win_oz: f32,
    inv_hcell: f32,
    hw: usize,
    k_cand: usize,
) -> u32 {
    if near.is_empty() || hw < 3 || k_cand == 0 || !dt4.is_finite() || dt4 <= 0.0 {
        return 0;
    }
    let lane = (tick & 3) as usize;
    let use_xy = ground_axes[1] == 1;

    const SEP_RADIUS: f32 = 1.2;
    const SEP_R2: f32 = SEP_RADIUS * SEP_RADIUS;
    const SEP_K: f32 = 0.8;
    const SEP_EPS: f32 = 0.02;
    const SEP_KR: f32 = SEP_K / (SEP_R2 + SEP_EPS);
    const INV_PACK_SCALE: f32 = 1.0 / 128.0;

    let r2v = simd4::splat(SEP_R2);
    let kv = simd4::splat(SEP_K);
    let ev = simd4::splat(SEP_EPS);
    let krv = simd4::splat(SEP_KR);
    let eps_d2 = simd4::splat(1.0e-6);
    let inv_s = simd4::splat(INV_PACK_SCALE);
    let off_x = simd4::splat(win_ox);
    let off_z = simd4::splat(win_oz);
    let iota = simd4::load(&[0.0, 1.0, 2.0, 3.0]);

    let max_cell_i = (hw as i32) - 3;
    let max_cell_f = max_cell_i as f32;
    let mut cand_evals = 0u32;

    for &entry in near {
        let c = (entry & 0xFFFF) as usize;
        let mk = (entry >> 16) as u8;
        if ((mk >> lane) & 1) == 0 || c >= WORLD_MAX_CHUNKS4 {
            continue;
        }
        let b = &world.bounds[c];
        let x = b.curr_px[lane];
        let z = if use_xy {
            b.curr_py[lane]
        } else {
            b.curr_pz[lane]
        };
        if !x.is_finite() || !z.is_finite() {
            continue;
        }

        let cx = (((x - win_ox) * inv_hcell).clamp(0.0, max_cell_f) as i32).clamp(0, max_cell_i)
            as usize
            + 1;
        let cz = (((z - win_oz) * inv_hcell).clamp(0.0, max_cell_f) as i32).clamp(0, max_cell_i)
            as usize
            + 1;
        let cell = cz * hw + cx;

        // Quantise self through the EXACT same 1/128 m packer so `self - self == 0` exactly.
        let qx = (((x - win_ox) * 128.0).clamp(0.0, 32767.0)) as u32;
        let qz = (((z - win_oz) * 128.0).clamp(0.0, 32767.0)) as u32;
        let sx = simd4::splat((qx as f32) * INV_PACK_SCALE + win_ox);
        let sz = simd4::splat((qz as f32) * INV_PACK_SCALE + win_oz);

        let mut ax = simd4::splat(0.0);
        let mut az = simd4::splat(0.0);
        let mut budget = k_cand as i32;

        // Rotate 3-row neighborhood order by `tick % 3` so southern cells never starve under K_CAND.
        let rows = match tick % 3 {
            0 => [cell - hw, cell, cell + hw],
            1 => [cell, cell + hw, cell - hw],
            _ => [cell + hw, cell - hw, cell],
        };
        for row in rows {
            let mut s = cell_start[row - 1] as usize;
            let e0 = cell_start[row + 2] as usize;
            if s >= e0 || budget <= 0 {
                continue;
            }
            let ev_limit = simd4::splat(e0 as f32);
            while s < e0 && budget > 0 {
                let (nx, nz) = unsafe {
                    debug_assert!(s + 4 <= sorted_pos.len());
                    simd4::load_packed_xz(sorted_pos.as_ptr().add(s), inv_s, off_x, off_z)
                };
                let valid_idx =
                    simd4::cmp_lt_mask(simd4::add(simd4::splat(s as f32), iota), ev_limit);
                let valid_bud = simd4::cmp_lt_mask(iota, simd4::splat(budget as f32));
                let valid = simd4::bit_and(valid_idx, valid_bud);

                let dx = simd4::sub(sx, nx);
                let dz = simd4::sub(sz, nz);
                let d2 = simd4::add(simd4::mul(dx, dx), simd4::mul(dz, dz));

                let in_rad = simd4::cmp_lt_mask(d2, r2v);
                let not_self = simd4::cmp_lt_mask(eps_d2, d2);
                let mask = simd4::bit_and(simd4::bit_and(valid, in_rad), not_self);

                let raw_w = simd4::sub(simd4::div(kv, simd4::add(d2, ev)), krv);
                let w = simd4::bit_and(mask, raw_w);

                ax = simd4::add(ax, simd4::mul(dx, w));
                az = simd4::add(az, simd4::mul(dz, w));

                let step_c = (e0 - s).min(budget as usize).min(4) as u32;
                cand_evals = cand_evals.wrapping_add(step_c);
                s += 4;
                budget -= step_c as i32;
            }
        }

        let fx = simd4::hsum(ax) * dt4;
        let fz = simd4::hsum(az) * dt4;
        let m = &mut world.motion[c];
        m.vel_x[lane] += fx;
        if use_xy {
            m.vel_y[lane] += fz;
        } else {
            m.vel_z[lane] += fz;
        }
    }

    cand_evals
}

/// Computes one interior row (`iz in 1..h-1`) of the 8-direction flow field using `U16x8` SIMD
/// (zero corner cutting across blocked orthogonal neighbors, deterministic `DIRS` tie-break,
/// bit-identical to scalar reference).
#[inline(never)]
pub fn nav_flowgen_row_simd_u16x8(
    cost: &[u8],
    integ: &[u16],
    flow_out: &mut [u8],
    w: usize,
    iz: usize,
) {
    if w < 3 {
        return;
    }
    let row_base = iz * w;
    let wall255 = simd4::u16x8_splat(gerry_abi::NAV_WALL as u16);
    let unreached_u16 = simd4::u16x8_splat(u16::MAX);
    let at_goal_u16 = simd4::u16x8_splat(gerry_abi::NAV_AT_GOAL as u16);
    let unreached_flow = simd4::u16x8_splat(gerry_abi::NAV_UNREACHED as u16);

    let mut ix = 1usize;
    while ix + 8 < w {
        let c = row_base + ix;
        unsafe {
            let center_i = simd4::u16x8_load_unaligned(integ.as_ptr().add(c));
            let center_c = simd4::u16x8_load_u8_zero_ext(cost.as_ptr().add(c));

            let cost_e = simd4::u16x8_load_u8_zero_ext(cost.as_ptr().add(c + 1));
            let cost_s = simd4::u16x8_load_u8_zero_ext(cost.as_ptr().add(c + w));
            let cost_w = simd4::u16x8_load_u8_zero_ext(cost.as_ptr().add(c - 1));
            let cost_n = simd4::u16x8_load_u8_zero_ext(cost.as_ptr().add(c - w));

            let blk_e = simd4::u16x8_eq(cost_e, wall255);
            let blk_s = simd4::u16x8_eq(cost_s, wall255);
            let blk_w = simd4::u16x8_eq(cost_w, wall255);
            let blk_n = simd4::u16x8_eq(cost_n, wall255);

            let mut best = center_i;
            let mut best_dir = at_goal_u16;

            // 0: E (+1, 0)
            let cand_e = simd4::u16x8_load_unaligned(integ.as_ptr().add(c + 1));
            let lt_e = simd4::u16x8_lt(cand_e, best);
            best = simd4::u16x8_bitselect(lt_e, cand_e, best);
            best_dir = simd4::u16x8_bitselect(lt_e, simd4::u16x8_splat(0), best_dir);

            // 1: SE (+1, +1) guarded by blk_e | blk_s
            let raw_se = simd4::u16x8_load_unaligned(integ.as_ptr().add(c + w + 1));
            let cand_se =
                simd4::u16x8_bitselect(simd4::u16x8_or(blk_e, blk_s), unreached_u16, raw_se);
            let lt_se = simd4::u16x8_lt(cand_se, best);
            best = simd4::u16x8_bitselect(lt_se, cand_se, best);
            best_dir = simd4::u16x8_bitselect(lt_se, simd4::u16x8_splat(1), best_dir);

            // 2: S (0, +1)
            let cand_s = simd4::u16x8_load_unaligned(integ.as_ptr().add(c + w));
            let lt_s = simd4::u16x8_lt(cand_s, best);
            best = simd4::u16x8_bitselect(lt_s, cand_s, best);
            best_dir = simd4::u16x8_bitselect(lt_s, simd4::u16x8_splat(2), best_dir);

            // 3: SW (-1, +1) guarded by blk_w | blk_s
            let raw_sw = simd4::u16x8_load_unaligned(integ.as_ptr().add(c + w - 1));
            let cand_sw =
                simd4::u16x8_bitselect(simd4::u16x8_or(blk_w, blk_s), unreached_u16, raw_sw);
            let lt_sw = simd4::u16x8_lt(cand_sw, best);
            best = simd4::u16x8_bitselect(lt_sw, cand_sw, best);
            best_dir = simd4::u16x8_bitselect(lt_sw, simd4::u16x8_splat(3), best_dir);

            // 4: W (-1, 0)
            let cand_w = simd4::u16x8_load_unaligned(integ.as_ptr().add(c - 1));
            let lt_w = simd4::u16x8_lt(cand_w, best);
            best = simd4::u16x8_bitselect(lt_w, cand_w, best);
            best_dir = simd4::u16x8_bitselect(lt_w, simd4::u16x8_splat(4), best_dir);

            // 5: NW (-1, -1) guarded by blk_w | blk_n
            let raw_nw = simd4::u16x8_load_unaligned(integ.as_ptr().add(c - w - 1));
            let cand_nw =
                simd4::u16x8_bitselect(simd4::u16x8_or(blk_w, blk_n), unreached_u16, raw_nw);
            let lt_nw = simd4::u16x8_lt(cand_nw, best);
            best = simd4::u16x8_bitselect(lt_nw, cand_nw, best);
            best_dir = simd4::u16x8_bitselect(lt_nw, simd4::u16x8_splat(5), best_dir);

            // 6: N (0, -1)
            let cand_n = simd4::u16x8_load_unaligned(integ.as_ptr().add(c - w));
            let lt_n = simd4::u16x8_lt(cand_n, best);
            best = simd4::u16x8_bitselect(lt_n, cand_n, best);
            best_dir = simd4::u16x8_bitselect(lt_n, simd4::u16x8_splat(6), best_dir);

            // 7: NE (+1, -1) guarded by blk_e | blk_n
            let raw_ne = simd4::u16x8_load_unaligned(integ.as_ptr().add(c - w + 1));
            let cand_ne =
                simd4::u16x8_bitselect(simd4::u16x8_or(blk_e, blk_n), unreached_u16, raw_ne);
            let lt_ne = simd4::u16x8_lt(cand_ne, best);
            best_dir = simd4::u16x8_bitselect(lt_ne, simd4::u16x8_splat(7), best_dir);

            let is_unreached = simd4::u16x8_eq(center_i, unreached_u16);
            let is_wall = simd4::u16x8_eq(center_c, wall255);
            let res = simd4::u16x8_bitselect(is_unreached, unreached_flow, best_dir);
            let res = simd4::u16x8_bitselect(is_wall, wall255, res);
            simd4::u16x8_store_low_bytes(flow_out.as_mut_ptr().add(c), res);
        }
        ix += 8;
    }

    // Scalar tail for remaining `< 8` columns in `[1..w-1)`
    const DIRS: [(isize, isize); 8] = [
        (1, 0),
        (1, 1),
        (0, 1),
        (-1, 1),
        (-1, 0),
        (-1, -1),
        (0, -1),
        (1, -1),
    ];
    let wi = w as isize;
    while ix < w - 1 {
        let c = row_base + ix;
        if cost[c] == gerry_abi::NAV_WALL {
            flow_out[c] = gerry_abi::NAV_WALL;
        } else {
            let ic = integ[c];
            if ic == u16::MAX {
                flow_out[c] = gerry_abi::NAV_UNREACHED;
            } else {
                let mut best = ic;
                let mut bd = gerry_abi::NAV_AT_GOAL;
                for (k, &(dx, dz)) in DIRS.iter().enumerate() {
                    if dx != 0 && dz != 0 {
                        let a = (c as isize + dx) as usize;
                        let b = (c as isize + dz * wi) as usize;
                        if cost[a] == gerry_abi::NAV_WALL || cost[b] == gerry_abi::NAV_WALL {
                            continue;
                        }
                    }
                    let m = (c as isize + dz * wi + dx) as usize;
                    let v = integ[m];
                    if v < best {
                        best = v;
                        bd = k as u8;
                    }
                }
                flow_out[c] = bd;
            }
        }
        ix += 1;
    }
}

#[cfg(target_arch = "wasm32")]
mod nav_simd_i32 {
    use core::arch::wasm32::*;
    pub type I32x4 = v128;

    #[inline(always)]
    pub fn splat(v: i32) -> I32x4 {
        i32x4_splat(v)
    }

    #[inline(always)]
    pub unsafe fn load_unaligned(ptr: *const i32) -> I32x4 {
        unsafe { v128_load(ptr as *const v128) }
    }

    #[inline(always)]
    pub unsafe fn load_u8_zero_ext(ptr: *const u8) -> I32x4 {
        unsafe {
            u32x4_extend_low_u16x8(u16x8_extend_low_u8x16(v128_load32_zero(ptr as *const u32)))
        }
    }

    #[inline(always)]
    pub fn eq(a: I32x4, b: I32x4) -> I32x4 {
        i32x4_eq(a, b)
    }

    #[inline(always)]
    pub fn lt(a: I32x4, b: I32x4) -> I32x4 {
        i32x4_lt(a, b)
    }

    #[inline(always)]
    pub fn or(a: I32x4, b: I32x4) -> I32x4 {
        v128_or(a, b)
    }

    #[inline(always)]
    pub fn bitselect(mask: I32x4, if_true: I32x4, if_false: I32x4) -> I32x4 {
        v128_bitselect(if_true, if_false, mask)
    }

    #[inline(always)]
    pub unsafe fn store_low_bytes(out_ptr: *mut u8, v: I32x4) {
        let p16 = i16x8_narrow_i32x4(v, v);
        let p8 = u8x16_narrow_i16x8(p16, p16);
        unsafe {
            v128_store32_lane::<0>(p8, out_ptr as *mut u32);
        }
    }
}

#[cfg(target_arch = "x86_64")]
mod nav_simd_i32 {
    use core::arch::x86_64::*;
    pub type I32x4 = __m128i;

    #[inline(always)]
    pub fn splat(v: i32) -> I32x4 {
        unsafe { _mm_set1_epi32(v) }
    }

    #[inline(always)]
    pub unsafe fn load_unaligned(ptr: *const i32) -> I32x4 {
        unsafe { _mm_loadu_si128(ptr as *const __m128i) }
    }

    #[inline(always)]
    pub unsafe fn load_u8_zero_ext(ptr: *const u8) -> I32x4 {
        unsafe {
            let raw = core::ptr::read_unaligned(ptr as *const i32);
            let v = _mm_cvtsi32_si128(raw);
            let zero = _mm_setzero_si128();
            let v16 = _mm_unpacklo_epi8(v, zero);
            _mm_unpacklo_epi16(v16, zero)
        }
    }

    #[inline(always)]
    pub fn eq(a: I32x4, b: I32x4) -> I32x4 {
        unsafe { _mm_cmpeq_epi32(a, b) }
    }

    #[inline(always)]
    pub fn lt(a: I32x4, b: I32x4) -> I32x4 {
        unsafe { _mm_cmplt_epi32(a, b) }
    }

    #[inline(always)]
    pub fn or(a: I32x4, b: I32x4) -> I32x4 {
        unsafe { _mm_or_si128(a, b) }
    }

    #[inline(always)]
    pub fn bitselect(mask: I32x4, if_true: I32x4, if_false: I32x4) -> I32x4 {
        unsafe {
            _mm_or_si128(
                _mm_and_si128(mask, if_true),
                _mm_andnot_si128(mask, if_false),
            )
        }
    }

    #[inline(always)]
    pub unsafe fn store_low_bytes(out_ptr: *mut u8, v: I32x4) {
        unsafe {
            let p16 = _mm_packs_epi32(v, v);
            let p8 = _mm_packus_epi16(p16, p16);
            core::ptr::write_unaligned(out_ptr as *mut i32, _mm_cvtsi128_si32(p8));
        }
    }
}

#[cfg(not(any(target_arch = "wasm32", target_arch = "x86_64")))]
mod nav_simd_i32 {
    pub type I32x4 = [i32; 4];

    #[inline(always)]
    pub fn splat(v: i32) -> I32x4 {
        [v; 4]
    }

    #[inline(always)]
    pub unsafe fn load_unaligned(ptr: *const i32) -> I32x4 {
        unsafe { [*(ptr), *(ptr.add(1)), *(ptr.add(2)), *(ptr.add(3))] }
    }

    #[inline(always)]
    pub unsafe fn load_u8_zero_ext(ptr: *const u8) -> I32x4 {
        unsafe {
            [
                *(ptr) as i32,
                *(ptr.add(1)) as i32,
                *(ptr.add(2)) as i32,
                *(ptr.add(3)) as i32,
            ]
        }
    }

    #[inline(always)]
    pub fn eq(a: I32x4, b: I32x4) -> I32x4 {
        [
            if a[0] == b[0] { -1 } else { 0 },
            if a[1] == b[1] { -1 } else { 0 },
            if a[2] == b[2] { -1 } else { 0 },
            if a[3] == b[3] { -1 } else { 0 },
        ]
    }

    #[inline(always)]
    pub fn lt(a: I32x4, b: I32x4) -> I32x4 {
        [
            if a[0] < b[0] { -1 } else { 0 },
            if a[1] < b[1] { -1 } else { 0 },
            if a[2] < b[2] { -1 } else { 0 },
            if a[3] < b[3] { -1 } else { 0 },
        ]
    }

    #[inline(always)]
    pub fn or(a: I32x4, b: I32x4) -> I32x4 {
        [a[0] | b[0], a[1] | b[1], a[2] | b[2], a[3] | b[3]]
    }

    #[inline(always)]
    pub fn bitselect(mask: I32x4, if_true: I32x4, if_false: I32x4) -> I32x4 {
        [
            if mask[0] != 0 {
                if_true[0]
            } else {
                if_false[0]
            },
            if mask[1] != 0 {
                if_true[1]
            } else {
                if_false[1]
            },
            if mask[2] != 0 {
                if_true[2]
            } else {
                if_false[2]
            },
            if mask[3] != 0 {
                if_true[3]
            } else {
                if_false[3]
            },
        ]
    }

    #[inline(always)]
    pub unsafe fn store_low_bytes(out_ptr: *mut u8, v: I32x4) {
        for (i, &val) in v.iter().enumerate() {
            unsafe {
                *out_ptr.add(i) = val as u8;
            }
        }
    }
}

/// Computes one interior row (`iz in 1..h-1`) of the 8-direction flow field from exact `i32`
/// cost-aware octile Dijkstra distances using strict IEEE-754 integer `I32x4` SIMD
/// (zero corner cutting across blocked orthogonal neighbors, deterministic `DIRS` tie-break).
#[inline(never)]
pub fn nav_flowgen_row_simd_i32x4(
    cost: &[u8],
    integ: &[i32],
    flow_out: &mut [u8],
    w: usize,
    iz: usize,
) {
    if w < 3 {
        return;
    }
    let row_base = iz * w;
    let wall255 = nav_simd_i32::splat(gerry_abi::NAV_WALL as i32);
    let unreached_i32 = nav_simd_i32::splat(i32::MAX);
    let at_goal_i32 = nav_simd_i32::splat(gerry_abi::NAV_AT_GOAL as i32);
    let unreached_flow = nav_simd_i32::splat(gerry_abi::NAV_UNREACHED as i32);

    let mut ix = 1usize;
    while ix + 4 < w {
        let c = row_base + ix;
        unsafe {
            let center_i = nav_simd_i32::load_unaligned(integ.as_ptr().add(c));
            let center_c = nav_simd_i32::load_u8_zero_ext(cost.as_ptr().add(c));

            let cost_e = nav_simd_i32::load_u8_zero_ext(cost.as_ptr().add(c + 1));
            let cost_s = nav_simd_i32::load_u8_zero_ext(cost.as_ptr().add(c + w));
            let cost_w = nav_simd_i32::load_u8_zero_ext(cost.as_ptr().add(c - 1));
            let cost_n = nav_simd_i32::load_u8_zero_ext(cost.as_ptr().add(c - w));

            let blk_e = nav_simd_i32::eq(cost_e, wall255);
            let blk_s = nav_simd_i32::eq(cost_s, wall255);
            let blk_w = nav_simd_i32::eq(cost_w, wall255);
            let blk_n = nav_simd_i32::eq(cost_n, wall255);

            let mut best = center_i;
            let mut best_dir = at_goal_i32;

            // 0: E (+1, 0)
            let cand_e = nav_simd_i32::load_unaligned(integ.as_ptr().add(c + 1));
            let lt_e = nav_simd_i32::lt(cand_e, best);
            best = nav_simd_i32::bitselect(lt_e, cand_e, best);
            best_dir = nav_simd_i32::bitselect(lt_e, nav_simd_i32::splat(0), best_dir);

            // 1: SE (+1, +1) guarded by blk_e | blk_s
            let raw_se = nav_simd_i32::load_unaligned(integ.as_ptr().add(c + w + 1));
            let cand_se =
                nav_simd_i32::bitselect(nav_simd_i32::or(blk_e, blk_s), unreached_i32, raw_se);
            let lt_se = nav_simd_i32::lt(cand_se, best);
            best = nav_simd_i32::bitselect(lt_se, cand_se, best);
            best_dir = nav_simd_i32::bitselect(lt_se, nav_simd_i32::splat(1), best_dir);

            // 2: S (0, +1)
            let cand_s = nav_simd_i32::load_unaligned(integ.as_ptr().add(c + w));
            let lt_s = nav_simd_i32::lt(cand_s, best);
            best = nav_simd_i32::bitselect(lt_s, cand_s, best);
            best_dir = nav_simd_i32::bitselect(lt_s, nav_simd_i32::splat(2), best_dir);

            // 3: SW (-1, +1) guarded by blk_w | blk_s
            let raw_sw = nav_simd_i32::load_unaligned(integ.as_ptr().add(c + w - 1));
            let cand_sw =
                nav_simd_i32::bitselect(nav_simd_i32::or(blk_w, blk_s), unreached_i32, raw_sw);
            let lt_sw = nav_simd_i32::lt(cand_sw, best);
            best = nav_simd_i32::bitselect(lt_sw, cand_sw, best);
            best_dir = nav_simd_i32::bitselect(lt_sw, nav_simd_i32::splat(3), best_dir);

            // 4: W (-1, 0)
            let cand_w = nav_simd_i32::load_unaligned(integ.as_ptr().add(c - 1));
            let lt_w = nav_simd_i32::lt(cand_w, best);
            best = nav_simd_i32::bitselect(lt_w, cand_w, best);
            best_dir = nav_simd_i32::bitselect(lt_w, nav_simd_i32::splat(4), best_dir);

            // 5: NW (-1, -1) guarded by blk_w | blk_n
            let raw_nw = nav_simd_i32::load_unaligned(integ.as_ptr().add(c - w - 1));
            let cand_nw =
                nav_simd_i32::bitselect(nav_simd_i32::or(blk_w, blk_n), unreached_i32, raw_nw);
            let lt_nw = nav_simd_i32::lt(cand_nw, best);
            best = nav_simd_i32::bitselect(lt_nw, cand_nw, best);
            best_dir = nav_simd_i32::bitselect(lt_nw, nav_simd_i32::splat(5), best_dir);

            // 6: N (0, -1)
            let cand_n = nav_simd_i32::load_unaligned(integ.as_ptr().add(c - w));
            let lt_n = nav_simd_i32::lt(cand_n, best);
            best = nav_simd_i32::bitselect(lt_n, cand_n, best);
            best_dir = nav_simd_i32::bitselect(lt_n, nav_simd_i32::splat(6), best_dir);

            // 7: NE (+1, -1) guarded by blk_e | blk_n
            let raw_ne = nav_simd_i32::load_unaligned(integ.as_ptr().add(c - w + 1));
            let cand_ne =
                nav_simd_i32::bitselect(nav_simd_i32::or(blk_e, blk_n), unreached_i32, raw_ne);
            let lt_ne = nav_simd_i32::lt(cand_ne, best);
            best_dir = nav_simd_i32::bitselect(lt_ne, nav_simd_i32::splat(7), best_dir);

            let is_unreached = nav_simd_i32::eq(center_i, unreached_i32);
            let is_wall = nav_simd_i32::eq(center_c, wall255);
            let res = nav_simd_i32::bitselect(is_unreached, unreached_flow, best_dir);
            let res = nav_simd_i32::bitselect(is_wall, wall255, res);
            nav_simd_i32::store_low_bytes(flow_out.as_mut_ptr().add(c), res);
        }
        ix += 4;
    }

    const DIRS: [(isize, isize); 8] = [
        (1, 0),
        (1, 1),
        (0, 1),
        (-1, 1),
        (-1, 0),
        (-1, -1),
        (0, -1),
        (1, -1),
    ];
    let wi = w as isize;
    while ix < w - 1 {
        let c = row_base + ix;
        if cost[c] == gerry_abi::NAV_WALL {
            flow_out[c] = gerry_abi::NAV_WALL;
        } else {
            let ic = integ[c];
            if ic == i32::MAX {
                flow_out[c] = gerry_abi::NAV_UNREACHED;
            } else {
                let mut best = ic;
                let mut bd = gerry_abi::NAV_AT_GOAL;
                for (k, &(dx, dz)) in DIRS.iter().enumerate() {
                    if dx != 0 && dz != 0 {
                        let a = (c as isize + dx) as usize;
                        let b = (c as isize + dz * wi) as usize;
                        if cost[a] == gerry_abi::NAV_WALL || cost[b] == gerry_abi::NAV_WALL {
                            continue;
                        }
                    }
                    let m = (c as isize + dz * wi + dx) as usize;
                    let v = integ[m];
                    if v < best {
                        best = v;
                        bd = k as u8;
                    }
                }
                flow_out[c] = bd;
            }
        }
        ix += 1;
    }
}

/// Summary returned by strict-IEEE 4-wide [`step_bullets_simd`].
#[derive(Copy, Clone, Debug, Default)]
pub struct BulletSimStepSummary {
    pub wall_or_bounds_hits: u32,
    pub player_hits: u32,
    pub player_hit_pos: [f32; 3],
    pub despawn_count: usize,
}

/// Strict IEEE-754 4-wide SIMD projectile integration + static solid-grid / door collision +
/// SIMD player squared-distance `movemask4` hit detection (0 `relaxed-simd`, 0 allocations).
#[cfg(feature = "dim3")]
#[inline(never)]
#[allow(clippy::too_many_arguments)]
pub fn step_bullets_simd(
    world: &mut AoSoAWorld,
    dt: f32,
    solid_grid: &[u8],
    grid_origin_x: f32,
    grid_origin_z: f32,
    grid_inv_cell: f32,
    grid_w: usize,
    grid_h: usize,
    door_closed: bool,
    door_min: [f32; 3],
    door_max: [f32; 3],
    arena_bounds: [f32; 4],
    player_pos: [f32; 3],
    player_hit_r_sq: f32,
    despawn_out: &mut [u32],
) -> BulletSimStepSummary {
    let mut summary = BulletSimStepSummary::default();
    if !dt.is_finite() || dt <= 0.0 || grid_w == 0 || grid_h == 0 {
        return summary;
    }

    let dt_v = simd4::splat(dt);
    let px_target = simd4::splat(player_pos[0]);
    let pz_target = simd4::splat(player_pos[2]);
    let py_target = simd4::splat(player_pos[1]);
    let r2_v = simd4::splat(player_hit_r_sq);
    let py_tol = simd4::splat(1.25);

    let min_x = simd4::splat(arena_bounds[0]);
    let max_x = simd4::splat(arena_bounds[1]);
    let min_z = simd4::splat(arena_bounds[2]);
    let max_z = simd4::splat(arena_bounds[3]);
    let zero_v = simd4::splat(0.0);
    let roof_y = simd4::splat(8.5);

    let bounds = &mut world.bounds;
    let transforms = &mut world.transforms;
    let motion = &world.motion;

    world
        .mask_tier_b_bullets
        .for_each_chunk4(|chunk_idx, active_mask| {
            if chunk_idx >= WORLD_MAX_CHUNKS4 {
                return;
            }
            let b = &mut bounds[chunk_idx];
            let t = &mut transforms[chunk_idx];
            let m = &motion[chunk_idx];

            let px = simd4::load(&b.curr_px);
            let py = simd4::load(&b.curr_py);
            let pz = simd4::load(&b.curr_pz);
            let vx = simd4::load(&m.vel_x);
            let vy = simd4::load(&m.vel_y);
            let vz = simd4::load(&m.vel_z);

            let nx = simd4::add(px, simd4::mul(vx, dt_v));
            let ny = simd4::add(py, simd4::mul(vy, dt_v));
            let nz = simd4::add(pz, simd4::mul(vz, dt_v));

            // Bounds check in SIMD (`nx < min_x | nx > max_x | nz < min_z | nz > max_z | ny <= 0 | ny >= 8.5`)
            let oob_x = simd4::movemask4(simd4::cmp_lt_mask(nx, min_x))
                | simd4::movemask4(simd4::cmp_lt_mask(max_x, nx));
            let oob_z = simd4::movemask4(simd4::cmp_lt_mask(nz, min_z))
                | simd4::movemask4(simd4::cmp_lt_mask(max_z, nz));
            let oob_y = simd4::movemask4(simd4::cmp_lt_mask(ny, zero_v))
                | simd4::movemask4(simd4::cmp_lt_mask(roof_y, ny));
            let oob_mask = (oob_x | oob_z | oob_y) & active_mask;

            // Player squared-distance + height band hit check in SIMD -> `movemask4`
            let dx = simd4::sub(nx, px_target);
            let dz = simd4::sub(nz, pz_target);
            let dy = simd4::abs(simd4::sub(ny, py_target));
            let d2 = simd4::add(simd4::mul(dx, dx), simd4::mul(dz, dz));
            let hit_rad = simd4::cmp_lt_mask(d2, r2_v);
            let hit_y = simd4::cmp_lt_mask(dy, py_tol);
            let player_hit_mask =
                simd4::movemask4(simd4::bit_and(hit_rad, hit_y)) & active_mask & !oob_mask;

            if active_mask == 0b1111 {
                simd4::store(&mut t.prev_px, px);
                simd4::store(&mut t.prev_py, py);
                simd4::store(&mut t.prev_pz, pz);
                simd4::store(&mut b.curr_px, nx);
                simd4::store(&mut b.curr_py, ny);
                simd4::store(&mut b.curr_pz, nz);
            } else {
                let lm = simd4::lane_mask4(active_mask);
                let old_ppx = simd4::load(&t.prev_px);
                let old_ppy = simd4::load(&t.prev_py);
                let old_ppz = simd4::load(&t.prev_pz);
                simd4::store(&mut t.prev_px, simd4::blend_mask(lm, px, old_ppx));
                simd4::store(&mut t.prev_py, simd4::blend_mask(lm, py, old_ppy));
                simd4::store(&mut t.prev_pz, simd4::blend_mask(lm, pz, old_ppz));
                simd4::store(&mut b.curr_px, simd4::blend_mask(lm, nx, px));
                simd4::store(&mut b.curr_py, simd4::blend_mask(lm, ny, py));
                simd4::store(&mut b.curr_pz, simd4::blend_mask(lm, nz, pz));
            }

            let base_id = (chunk_idx as u32) << 2;
            let mut m_active = active_mask;
            while m_active != 0 {
                let lane = m_active.trailing_zeros() as usize;
                m_active &= m_active - 1;
                let lbit = 1u8 << lane;

                let mut kill = (oob_mask & lbit) != 0;
                let bx = b.curr_px[lane];
                let by = b.curr_py[lane];
                let bz = b.curr_pz[lane];

                if !kill {
                    if (player_hit_mask & lbit) != 0 {
                        summary.player_hits += 1;
                        if summary.player_hits == 1 {
                            summary.player_hit_pos = [bx, by, bz];
                        }
                        kill = true;
                    } else if door_closed
                        && bx >= door_min[0]
                        && bx <= door_max[0]
                        && by >= door_min[1]
                        && by <= door_max[1]
                        && bz >= door_min[2]
                        && bz <= door_max[2]
                    {
                        summary.wall_or_bounds_hits += 1;
                        kill = true;
                    } else if by < 3.6 {
                        let gx = ((bx - grid_origin_x) * grid_inv_cell) as isize;
                        let gz = ((bz - grid_origin_z) * grid_inv_cell) as isize;
                        if gx >= 0
                            && (gx as usize) < grid_w
                            && gz >= 0
                            && (gz as usize) < grid_h
                            && solid_grid[(gz as usize) * grid_w + (gx as usize)] != 0
                        {
                            summary.wall_or_bounds_hits += 1;
                            kill = true;
                        }
                    }
                } else {
                    summary.wall_or_bounds_hits += 1;
                }

                if kill && summary.despawn_count < despawn_out.len() {
                    despawn_out[summary.despawn_count] = base_id + (lane as u32);
                    summary.despawn_count += 1;
                }
            }
        });

    summary
}
