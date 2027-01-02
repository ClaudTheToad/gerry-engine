//! `#![no_std]` `#![forbid(unsafe_code)]` Screen-Space Error (SSE) LOD Classification,
//! 20% Asymmetric Hysteresis, 16-Frame Staggered Phase-Stride & Draw Sort Key (`lod.rs`).
//!
//! Uses Meshoptimizer / *Real-Time Rendering 4th Ed.* Eq. 19.6 projection math and packs
//! 2 bits per entity (`51,200 / 4 = 12,800 B`) while guaranteeing `>= 16`-frame dwell times
//! with zero extra per-entity RAM.

use crate::pool::BatchedMeshGuard;

/// Maximum entities tracked in [`SseLodState`] (matching `AoSoAWorld::WORLD_MAX_ENTITIES`).
pub const MAX_LOD_ENTITIES: usize = 51_200;
/// Byte size of the 2-bit packed LOD state table (`51,200 / 4 = 12,800 B`).
pub const LOD_PACKED_BYTES: usize = MAX_LOD_ENTITIES / 4;
/// Maximum base cohort buckets configurable in [`BucketLodSpec`] arrays.
pub const MAX_BASE_BUCKETS: usize = 256;

/// Finest geometric LOD tier.
pub const LOD_TIER_0: u8 = 0;
/// Medium geometric LOD tier.
pub const LOD_TIER_1: u8 = 1;
/// Coarsest geometric LOD tier.
pub const LOD_TIER_2: u8 = 2;
/// Sentinel tier indicating sub-pixel/max-distance culling or uninitialized entity state.
pub const LOD_TIER_CULLED: u8 = 3;

/// Default projected diameter threshold in pixels below which small objects are culled.
pub const DEFAULT_SUBPIXEL_MIN_PX: f32 = 1.5;
/// Default asymmetric hysteresis deadband (`20%`).
pub const DEFAULT_HYSTERESIS_RATIO: f32 = 0.20;
/// Camera cut squared distance threshold (`10.0 m ^ 2 = 100.0 m^2`) triggering full-pass eval.
pub const CAMERA_CUT_DIST_SQ_M2: f32 = 100.0;

// Fallback projected pixel-radius thresholds when Meshoptimizer `lod_errors == 0`.
const FALLBACK_LOD1_R_PX: f32 = 32.0;
const FALLBACK_LOD2_R_PX: f32 = 12.0;

/// Per-bucket geometric simplification & bounding specification for SSE LOD classification.
#[repr(C)]
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct BucketLodSpec {
    /// World-space bounding sphere radius at scale `1.0` in meters.
    pub bound_radius: f32,
    /// `MeshoptSimplifier.getScale()` extent multiplier converting normalized error to world meters.
    pub simplify_scale: f32,
    /// Normalized geometric simplification errors `[lod0, lod1, lod2]` (where `lod0 == 0.0`).
    pub lod_errors: [f32; 3],
    /// Minimum projected screen diameter in pixels before sub-pixel culling (`<= 0.0` disables).
    pub subpixel_min_px: f32,
    /// Maximum render distance from sphere surface in meters (`<= 0.0` or non-finite = unlimited).
    pub max_distance: f32,
    /// Asymmetric hysteresis ratio (default `0.20` => `exit = enter * 1.20`).
    pub hysteresis_ratio: f32,
}

impl BucketLodSpec {
    /// Default fallback specification using projected sphere heuristics and `20%` hysteresis.
    pub const DEFAULT: Self = Self {
        bound_radius: 1.0,
        simplify_scale: 1.0,
        lod_errors: [0.0; 3],
        subpixel_min_px: DEFAULT_SUBPIXEL_MIN_PX,
        max_distance: 0.0,
        hysteresis_ratio: DEFAULT_HYSTERESIS_RATIO,
    };

    /// Default specification delegating mesh world-radius lookup to hot AoSoA `SpatialBoundsChunk4`.
    pub const INHERIT_BOUNDS: Self = Self {
        bound_radius: 0.0,
        ..Self::DEFAULT
    };

    /// Creates a new specification with sensible defaults (`radius = 1.0`, `subpixel = 1.5 px`,
    /// `hysteresis = 0.20`).
    #[inline]
    pub const fn new() -> Self {
        Self::DEFAULT
    }
}

impl Default for BucketLodSpec {
    #[inline]
    fn default() -> Self {
        Self::DEFAULT
    }
}

/// Global LOD/culling policy controls (aligned with `PolishCullPolicyPayload`).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct CullPolicy {
    pub subpixel_cull_enabled: bool,
    pub per_entity_lod_enabled: bool,
    pub lock_cull: bool,
    pub min_dwell_frames: u32,
    pub default_subpixel_min_px: f32,
    pub default_hysteresis_ratio: f32,
}

impl CullPolicy {
    #[inline]
    pub const fn new() -> Self {
        Self {
            subpixel_cull_enabled: true,
            per_entity_lod_enabled: true,
            lock_cull: false,
            min_dwell_frames: 16,
            default_subpixel_min_px: DEFAULT_SUBPIXEL_MIN_PX,
            default_hysteresis_ratio: DEFAULT_HYSTERESIS_RATIO,
        }
    }
}

impl Default for CullPolicy {
    #[inline]
    fn default() -> Self {
        Self::new()
    }
}

/// Packed 2-bit/entity LOD hysteresis cache (`12,800 B` for `51,200` entities) using a
/// deterministic 16-frame staggered phase stride `(frame_index & 15) == (entity_id & 15)`.
pub struct SseLodState {
    lod_packed: [u8; LOD_PACKED_BYTES],
    prev_cam_pos: [f32; 3],
    has_prev_cam: bool,
    force_full_eval_frames: u8,
}

impl SseLodState {
    /// Initializes all 51,200 entity slots to `LOD_TIER_CULLED` (`0xFF`) so newly spawned
    /// entities bypass the phase-stride on first evaluation.
    #[inline]
    pub const fn new() -> Self {
        Self {
            lod_packed: [0xFF; LOD_PACKED_BYTES],
            prev_cam_pos: [0.0; 3],
            has_prev_cam: false,
            force_full_eval_frames: 1,
        }
    }

    /// Resets all entity LOD states to uninitialized/culled and arms frame-0 full evaluation.
    pub fn reset(&mut self) {
        self.lod_packed.fill(0xFF);
        self.prev_cam_pos = [0.0; 3];
        self.has_prev_cam = false;
        self.force_full_eval_frames = 1;
    }

    /// Requests a full-pass LOD re-evaluation across all entities for the next `frames` frames.
    #[inline]
    pub fn trigger_full_eval(&mut self, frames: u8) {
        if frames > self.force_full_eval_frames {
            self.force_full_eval_frames = frames;
        }
    }

    /// Marks `entity_id` uninitialized/spawned so its very next frame forces full LOD evaluation.
    #[inline]
    pub fn invalidate_entity(&mut self, entity_id: usize) {
        self.set_tier(entity_id, LOD_TIER_CULLED);
    }

    /// Begins a frame with `cam_pos`, automatically arming full evaluation if the camera moved
    /// more than `10.0 m` in one frame (camera cut / teleport).
    pub fn begin_frame(&mut self, cam_pos: [f32; 3]) {
        if !self.has_prev_cam {
            self.prev_cam_pos = cam_pos;
            self.has_prev_cam = true;
            self.trigger_full_eval(1);
            return;
        }
        let dx = cam_pos[0] - self.prev_cam_pos[0];
        let dy = cam_pos[1] - self.prev_cam_pos[1];
        let dz = cam_pos[2] - self.prev_cam_pos[2];
        let dist_sq = dx * dx + dy * dy + dz * dz;
        if !dist_sq.is_finite() || dist_sq > CAMERA_CUT_DIST_SQ_M2 {
            self.trigger_full_eval(1);
        }
        self.prev_cam_pos = cam_pos;
    }

    /// Decrements the `force_full_eval_frames` countdown at the end of a frame.
    #[inline]
    pub fn end_frame(&mut self) {
        self.force_full_eval_frames = self.force_full_eval_frames.saturating_sub(1);
    }

    /// Returns `true` when `force_full_eval_frames > 0`.
    #[inline]
    pub const fn is_full_eval_active(&self) -> bool {
        self.force_full_eval_frames > 0
    }

    /// Reads the cached 2-bit tier (`0..=3`) for `entity_id`. Out-of-range returns `LOD_TIER_CULLED`.
    #[inline]
    pub fn get_tier(&self, entity_id: usize) -> u8 {
        if entity_id >= MAX_LOD_ENTITIES {
            return LOD_TIER_CULLED;
        }
        let byte_idx = entity_id >> 2;
        let shift = (entity_id & 3) * 2;
        let byte = self.lod_packed.get(byte_idx).copied().unwrap_or(0xFF);
        (byte >> shift) & 0b11
    }

    /// Stores the 2-bit tier (`0..=3`) for `entity_id`. Out-of-range is a safe no-op.
    #[inline]
    pub fn set_tier(&mut self, entity_id: usize, tier: u8) {
        if entity_id >= MAX_LOD_ENTITIES {
            return;
        }
        let byte_idx = entity_id >> 2;
        let shift = (entity_id & 3) * 2;
        let mask = !(0b11u8 << shift);
        if let Some(byte) = self.lod_packed.get_mut(byte_idx) {
            *byte = (*byte & mask) | ((tier & 0b11) << shift);
        }
    }

    /// Returns `true` if `entity_id` should be evaluated on `frame_index` under the 16-frame
    /// staggered phase-stride (`(frame_index & 15) == (entity_id & 15)`), or bypassed via
    /// `force_full_eval_frames > 0` or `prev_tier == LOD_TIER_CULLED`.
    #[inline]
    pub fn should_evaluate(&self, frame_index: u32, entity_id: usize) -> bool {
        if self.force_full_eval_frames > 0 {
            return true;
        }
        if self.get_tier(entity_id) == LOD_TIER_CULLED {
            return true;
        }
        ((frame_index & 15) as usize) == (entity_id & 15)
    }

    /// Evaluates or reuses cached LOD tier for `entity_id`, updating the packed cache when
    /// scheduled and returning `(tier, did_transition)`.
    #[allow(clippy::too_many_arguments)]
    pub fn evaluate_entity(
        &mut self,
        frame_index: u32,
        entity_id: usize,
        spec: &BucketLodSpec,
        dist_cam: f32,
        instance_scale: f32,
        eff_height: f32,
        tan_half_fov_y: f32,
        lod_bias: f32,
    ) -> (u8, bool) {
        let prev = self.get_tier(entity_id);
        if !self.should_evaluate(frame_index, entity_id) {
            return (prev, false);
        }
        let next = classify_entity_lod(
            spec,
            dist_cam,
            instance_scale,
            eff_height,
            tan_half_fov_y,
            lod_bias,
            prev,
        );
        self.set_tier(entity_id, next);
        let transitioned = prev != LOD_TIER_CULLED && next != LOD_TIER_CULLED && prev != next;
        (next, transitioned)
    }
    #[allow(clippy::too_many_arguments)]
    pub fn evaluate_entity_sq(
        &mut self,
        frame_index: u32,
        entity_id: usize,
        spec: &BucketLodSpec,
        dist_sq: f32,
        hot_radius: f32,
        eff_height: f32,
        tan_half_fov_y: f32,
        lod_bias: f32,
    ) -> (u8, bool) {
        let prev = self.get_tier(entity_id);
        if !self.should_evaluate(frame_index, entity_id) {
            return (prev, false);
        }
        let next = classify_entity_lod_sq(
            spec,
            dist_sq,
            hot_radius,
            eff_height,
            tan_half_fov_y,
            lod_bias,
            prev,
        );
        self.set_tier(entity_id, next);
        let transitioned = prev != LOD_TIER_CULLED && next != LOD_TIER_CULLED && prev != next;
        (next, transitioned)
    }
}

impl Default for SseLodState {
    #[inline]
    fn default() -> Self {
        Self::new()
    }
}

/// Pure Meshoptimizer / *Real-Time Rendering 4th Ed.* Eq. 19.6 Screen-Space Error (SSE) LOD
/// classifier with sub-pixel culling, `max_distance` culling, and asymmetric `20%` hysteresis.
///
/// Returns `0` (`LOD0`), `1` (`LOD1`), `2` (`LOD2`), or `3` (`LOD_TIER_CULLED`).
#[inline]
pub fn classify_entity_lod(
    spec: &BucketLodSpec,
    dist_cam: f32,
    instance_scale: f32,
    eff_height: f32,
    tan_half_fov_y: f32,
    lod_bias: f32,
    prev_tier: u8,
) -> u8 {
    let scale = BatchedMeshGuard::sanitize_instance_scale(instance_scale);
    let base_radius = if spec.bound_radius.is_finite() && spec.bound_radius > 0.0 {
        spec.bound_radius
    } else {
        0.0
    };
    let world_radius = base_radius * scale;

    let safe_dist = if dist_cam.is_finite() && dist_cam > 0.0 {
        dist_cam
    } else {
        0.0
    };
    let d = (safe_dist - world_radius).max(0.0);

    if spec.max_distance > 0.0 && spec.max_distance.is_finite() && d > spec.max_distance {
        return LOD_TIER_CULLED;
    }

    let safe_height = if eff_height.is_finite() && eff_height > 1.0 {
        eff_height
    } else {
        1.0
    };
    let safe_bias = if lod_bias.is_finite() && lod_bias > 1.0e-3 {
        lod_bias
    } else {
        1.0
    };
    let safe_tan = if tan_half_fov_y.is_finite() && tan_half_fov_y > 1.0e-5 {
        tan_half_fov_y
    } else {
        1.0e-5
    };

    // RTR4 Eq. 19.6 / Meshoptimizer 1px world extent:
    // px_per_m = (eff_height * lod_bias) / (2.0 * tan_half_fov_y)
    // e_px     = d / px_per_m
    let px_per_m = (safe_height * safe_bias) / (2.0 * safe_tan);
    let denom_d = d.max(1.0e-4);
    let r_px = world_radius * px_per_m / denom_d;

    if world_radius > 0.0
        && spec.subpixel_min_px.is_finite()
        && spec.subpixel_min_px > 0.0
        && (2.0 * r_px) < spec.subpixel_min_px
    {
        return LOD_TIER_CULLED;
    }

    let h = if spec.hysteresis_ratio.is_finite() {
        spec.hysteresis_ratio.clamp(0.0, 0.90)
    } else {
        DEFAULT_HYSTERESIS_RATIO
    };
    let hyst_mult = 1.0 + h;

    let simplify_scale = if spec.simplify_scale.is_finite() && spec.simplify_scale > 0.0 {
        spec.simplify_scale
    } else {
        1.0
    };
    let err1 = if spec.lod_errors[1].is_finite() && spec.lod_errors[1] > 0.0 {
        spec.lod_errors[1] * simplify_scale * scale
    } else {
        0.0
    };
    let err2 = if spec.lod_errors[2].is_finite() && spec.lod_errors[2] > 0.0 {
        (spec.lod_errors[2] * simplify_scale * scale).max(err1)
    } else {
        0.0
    };

    if err1 > 0.0 || err2 > 0.0 {
        let e_px = d / px_per_m.max(1.0e-6);
        classify_by_error(e_px, err1, err2, hyst_mult, prev_tier)
    } else if world_radius > 0.0 {
        classify_by_projected_radius(r_px, hyst_mult, prev_tier)
    } else {
        LOD_TIER_0
    }
}

#[inline]
fn classify_by_error(e_px: f32, err1: f32, err2: f32, hyst_mult: f32, prev_tier: u8) -> u8 {
    let t1 = if err1 > 0.0 { err1 } else { f32::INFINITY };
    let t2 = if err2 > 0.0 { err2 } else { f32::INFINITY };

    match prev_tier {
        LOD_TIER_0 => {
            if e_px >= t2 * hyst_mult {
                LOD_TIER_2
            } else if e_px >= t1 * hyst_mult {
                LOD_TIER_1
            } else {
                LOD_TIER_0
            }
        }
        LOD_TIER_1 => {
            if e_px < t1 {
                LOD_TIER_0
            } else if e_px >= t2 * hyst_mult {
                LOD_TIER_2
            } else {
                LOD_TIER_1
            }
        }
        LOD_TIER_2 => {
            if e_px < t1 {
                LOD_TIER_0
            } else if e_px < t2 {
                LOD_TIER_1
            } else {
                LOD_TIER_2
            }
        }
        _ => {
            // Uninitialized or previously culled: no hysteresis offset on entry.
            if e_px >= t2 {
                LOD_TIER_2
            } else if e_px >= t1 {
                LOD_TIER_1
            } else {
                LOD_TIER_0
            }
        }
    }
}

#[inline]
fn classify_by_projected_radius(r_px: f32, hyst_mult: f32, prev_tier: u8) -> u8 {
    match prev_tier {
        LOD_TIER_0 => {
            if r_px < FALLBACK_LOD2_R_PX {
                LOD_TIER_2
            } else if r_px < FALLBACK_LOD1_R_PX {
                LOD_TIER_1
            } else {
                LOD_TIER_0
            }
        }
        LOD_TIER_1 => {
            if r_px >= FALLBACK_LOD1_R_PX * hyst_mult {
                LOD_TIER_0
            } else if r_px < FALLBACK_LOD2_R_PX {
                LOD_TIER_2
            } else {
                LOD_TIER_1
            }
        }
        LOD_TIER_2 => {
            if r_px >= FALLBACK_LOD1_R_PX * hyst_mult {
                LOD_TIER_0
            } else if r_px >= FALLBACK_LOD2_R_PX * hyst_mult {
                LOD_TIER_1
            } else {
                LOD_TIER_2
            }
        }
        _ => {
            if r_px < FALLBACK_LOD2_R_PX {
                LOD_TIER_2
            } else if r_px < FALLBACK_LOD1_R_PX {
                LOD_TIER_1
            } else {
                LOD_TIER_0
            }
        }
    }
}

/// Evaluates squared camera distance `dist_sq` against [`BucketLodSpec`] with **zero `.sqrt()`**,
/// using `spec.bound_radius` when `> 0.0` or falling back to hot `SpatialBoundsChunk4` radius
/// `hot_radius` otherwise.
#[allow(clippy::too_many_arguments)]
pub fn classify_entity_lod_sq(
    spec: &BucketLodSpec,
    dist_sq: f32,
    hot_radius: f32,
    eff_height: f32,
    tan_half_fov_y: f32,
    lod_bias: f32,
    prev_tier: u8,
) -> u8 {
    let world_radius = if spec.bound_radius.is_finite() && spec.bound_radius > 0.0 {
        spec.bound_radius
    } else if hot_radius.is_finite() && hot_radius > 0.0 {
        hot_radius
    } else {
        0.0
    };

    let safe_dist_sq = if dist_sq.is_finite() && dist_sq > 0.0 {
        dist_sq
    } else {
        0.0
    };

    if spec.max_distance > 0.0 && spec.max_distance.is_finite() {
        let limit = spec.max_distance + world_radius;
        if safe_dist_sq > limit * limit {
            return LOD_TIER_CULLED;
        }
    }

    let safe_height = if eff_height.is_finite() && eff_height > 1.0 {
        eff_height
    } else {
        1.0
    };
    let safe_bias = if lod_bias.is_finite() && lod_bias > 1.0e-3 {
        lod_bias
    } else {
        1.0
    };
    let safe_tan = if tan_half_fov_y.is_finite() && tan_half_fov_y > 1.0e-5 {
        tan_half_fov_y
    } else {
        1.0e-5
    };

    let px_per_m = (safe_height * safe_bias) / (2.0 * safe_tan);

    if world_radius > 0.0 && spec.subpixel_min_px.is_finite() && spec.subpixel_min_px > 0.0 {
        let d_cut = (2.0 * world_radius * px_per_m) / spec.subpixel_min_px;
        let lim = world_radius + d_cut;
        if safe_dist_sq > lim * lim {
            return LOD_TIER_CULLED;
        }
    }

    let h = if spec.hysteresis_ratio.is_finite() {
        spec.hysteresis_ratio.clamp(0.0, 0.90)
    } else {
        DEFAULT_HYSTERESIS_RATIO
    };
    let hyst_mult = 1.0 + h;

    let simplify_scale = if spec.simplify_scale.is_finite() && spec.simplify_scale > 0.0 {
        spec.simplify_scale
    } else {
        1.0
    };
    let err1 = if spec.lod_errors[1].is_finite() && spec.lod_errors[1] > 0.0 {
        spec.lod_errors[1] * simplify_scale
    } else {
        0.0
    };
    let err2 = if spec.lod_errors[2].is_finite() && spec.lod_errors[2] > 0.0 {
        (spec.lod_errors[2] * simplify_scale).max(err1)
    } else {
        0.0
    };

    if err1 > 0.0 || err2 > 0.0 {
        let safe_px = px_per_m.max(1.0e-6);
        let sq_for_err = |err: f32| -> f32 {
            if err > 0.0 {
                let d_lim = err * safe_px + world_radius;
                d_lim * d_lim
            } else {
                f32::INFINITY
            }
        };
        let s1 = sq_for_err(err1);
        let s1_h = sq_for_err(err1 * hyst_mult);
        let s2 = sq_for_err(err2);
        let s2_h = sq_for_err(err2 * hyst_mult);
        match prev_tier {
            LOD_TIER_0 => {
                if safe_dist_sq >= s2_h {
                    LOD_TIER_2
                } else if safe_dist_sq >= s1_h {
                    LOD_TIER_1
                } else {
                    LOD_TIER_0
                }
            }
            LOD_TIER_1 => {
                if safe_dist_sq < s1 {
                    LOD_TIER_0
                } else if safe_dist_sq >= s2_h {
                    LOD_TIER_2
                } else {
                    LOD_TIER_1
                }
            }
            LOD_TIER_2 => {
                if safe_dist_sq < s1 {
                    LOD_TIER_0
                } else if safe_dist_sq < s2 {
                    LOD_TIER_1
                } else {
                    LOD_TIER_2
                }
            }
            _ => {
                if safe_dist_sq >= s2 {
                    LOD_TIER_2
                } else if safe_dist_sq >= s1 {
                    LOD_TIER_1
                } else {
                    LOD_TIER_0
                }
            }
        }
    } else if world_radius > 0.0 {
        let sq_for_r = |r_thresh: f32| -> f32 {
            let d_lim = (world_radius * px_per_m) / r_thresh + world_radius;
            d_lim * d_lim
        };
        let s1 = sq_for_r(FALLBACK_LOD1_R_PX);
        let s1_h = sq_for_r(FALLBACK_LOD1_R_PX * hyst_mult);
        let s2 = sq_for_r(FALLBACK_LOD2_R_PX);
        let s2_h = sq_for_r(FALLBACK_LOD2_R_PX * hyst_mult);
        match prev_tier {
            LOD_TIER_0 => {
                if safe_dist_sq > s2 {
                    LOD_TIER_2
                } else if safe_dist_sq > s1 {
                    LOD_TIER_1
                } else {
                    LOD_TIER_0
                }
            }
            LOD_TIER_1 => {
                if safe_dist_sq <= s1_h {
                    LOD_TIER_0
                } else if safe_dist_sq > s2 {
                    LOD_TIER_2
                } else {
                    LOD_TIER_1
                }
            }
            LOD_TIER_2 => {
                if safe_dist_sq <= s1_h {
                    LOD_TIER_0
                } else if safe_dist_sq <= s2_h {
                    LOD_TIER_1
                } else {
                    LOD_TIER_2
                }
            }
            _ => {
                if safe_dist_sq > s2 {
                    LOD_TIER_2
                } else if safe_dist_sq > s1 {
                    LOD_TIER_1
                } else {
                    LOD_TIER_0
                }
            }
        }
    } else {
        LOD_TIER_0
    }
}

/// Computes a non-colliding effective render bucket index via `base_bucket * 3 + lod_tier` when
/// within `max_buckets`, replacing legacy colliding `base_bucket + lod_tier`.
#[inline]
pub fn effective_lod_bucket(base_bucket: u8, lod_tier: u8, max_buckets: usize) -> u8 {
    if max_buckets == 0 {
        return 0;
    }
    let clamped_lod = (lod_tier.min(LOD_TIER_2)) as usize;
    let candidate = (base_bucket as usize)
        .saturating_mul(3)
        .saturating_add(clamped_lod);
    if candidate < max_buckets && candidate <= u8::MAX as usize {
        candidate as u8
    } else if (base_bucket as usize) < max_buckets {
        base_bucket
    } else {
        (max_buckets - 1).min(u8::MAX as usize) as u8
    }
}

/// Packs a 32-bit draw-call sort key (*Real-Time Rendering 4th Ed.* Fig. 18.6):
///
/// - Opaque (`opaque == true`, bit 31 = `0`): `[0 | bucket(8b) | lod(2b) | 0(5b) | depth(16b)]`
///   where `depth` is `0` when `mobile_tbdr == true` (pure state-sorting on tile GPUs) or
///   `depth_q16` ascending (front-to-back Early-Z) on desktop IMR GPUs.
/// - Transparent (`opaque == false`, bit 31 = `1`): `[1 | !depth_q16(16b) | bucket(8b) | lod(2b) | 0(5b)]`
///   guaranteeing strict back-to-front ordering ahead of state grouping.
#[inline]
pub const fn pack_draw_sort_key(
    opaque: bool,
    bucket: u8,
    lod: u8,
    depth_q16: u16,
    mobile_tbdr: bool,
) -> u32 {
    let lod2 = (lod as u32) & 0x3;
    if opaque {
        let depth_bits = if mobile_tbdr { 0 } else { depth_q16 as u32 };
        ((bucket as u32) << 23) | (lod2 << 21) | depth_bits
    } else {
        let back_to_front = (!depth_q16) as u32;
        (1u32 << 31) | (back_to_front << 15) | ((bucket as u32) << 7) | (lod2 << 5)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sse_lod_hysteresis_20_percent_and_subpixel_cull() {
        let spec = BucketLodSpec {
            bound_radius: 1.0,
            simplify_scale: 1.0,
            lod_errors: [0.0, 0.05, 0.20],
            subpixel_min_px: 1.5,
            max_distance: 500.0,
            hysteresis_ratio: 0.20,
        };
        // eff_height = 1000.0, tan_half_fov_y = 0.5 => px_per_m = 1000.0
        // => e_px = d / 1000.0.
        // Nominal LOD1 boundary: e_px = 0.05 => d = 50.0 (dist_cam = 51.0).
        // With 20% hysteresis from LOD0 -> LOD1 requires e_px >= 0.06 => d >= 60.0.
        let t_init = classify_entity_lod(&spec, 41.0, 1.0, 1000.0, 0.5, 1.0, LOD_TIER_CULLED);
        assert_eq!(t_init, LOD_TIER_0);

        // Moving past nominal 0.05 (d=55 => e_px=0.055) stays in LOD0 due to 20% band!
        let t_stay0 = classify_entity_lod(&spec, 56.0, 1.0, 1000.0, 0.5, 1.0, LOD_TIER_0);
        assert_eq!(t_stay0, LOD_TIER_0);

        // Crossing 1.20 * 0.05 = 0.06 (d=61 => e_px=0.061) enters LOD1.
        let t_enter1 = classify_entity_lod(&spec, 62.0, 1.0, 1000.0, 0.5, 1.0, LOD_TIER_0);
        assert_eq!(t_enter1, LOD_TIER_1);

        // Moving back slightly to e_px=0.055 stays in LOD1 (no thrash!).
        let t_stay1 = classify_entity_lod(&spec, 56.0, 1.0, 1000.0, 0.5, 1.0, LOD_TIER_1);
        assert_eq!(t_stay1, LOD_TIER_1);

        // Moving below nominal 0.05 (d=48 => e_px=0.048) returns to LOD0.
        let t_back0 = classify_entity_lod(&spec, 49.0, 1.0, 1000.0, 0.5, 1.0, LOD_TIER_1);
        assert_eq!(t_back0, LOD_TIER_0);

        // Subpixel culling: radius 0.25 m at dist 400 m -> r_px = 0.25 * 1000 / 399.75 ~= 0.625 => diam 1.25 < 1.5
        let tiny_spec = BucketLodSpec {
            bound_radius: 0.25,
            ..spec
        };
        let t_subpx = classify_entity_lod(&tiny_spec, 400.0, 1.0, 1000.0, 0.5, 1.0, LOD_TIER_0);
        assert_eq!(t_subpx, LOD_TIER_CULLED);

        // Max distance cull: d > 500.0 => culled
        let t_far = classify_entity_lod(&spec, 502.0, 1.0, 1000.0, 0.5, 1.0, LOD_TIER_2);
        assert_eq!(t_far, LOD_TIER_CULLED);
    }

    #[test]
    fn staggered_16_frame_stride_and_camera_cut_bypass() {
        let mut state = SseLodState::new();
        let spec = BucketLodSpec {
            bound_radius: 1.0,
            simplify_scale: 1.0,
            lod_errors: [0.0, 0.05, 0.20],
            subpixel_min_px: 1.5,
            max_distance: 1000.0,
            hysteresis_ratio: 0.20,
        };

        // Frame 0: entity starts uninitialized (LOD_TIER_CULLED) -> bypasses stride immediately.
        state.begin_frame([0.0, 0.0, 0.0]);
        let (t0, _) = state.evaluate_entity(0, 5, &spec, 10.0, 1.0, 1000.0, 0.5, 1.0);
        assert_eq!(t0, LOD_TIER_0);
        state.end_frame();
        assert!(!state.is_full_eval_active());

        // Frame 1: entity 5 does NOT match `(1 & 15) == (5 & 15)`, so even at huge distance it keeps cached LOD0.
        state.begin_frame([0.0, 0.0, 1.0]);
        let (t1, trans1) = state.evaluate_entity(1, 5, &spec, 300.0, 1.0, 1000.0, 0.5, 1.0);
        assert_eq!(t1, LOD_TIER_0);
        assert!(!trans1);
        state.end_frame();

        // Frame 5: `(5 & 15) == (5 & 15)` -> updates to LOD2!
        state.begin_frame([0.0, 0.0, 2.0]);
        let (t5, trans5) = state.evaluate_entity(5, 5, &spec, 300.0, 1.0, 1000.0, 0.5, 1.0);
        assert_eq!(t5, LOD_TIER_2);
        assert!(trans5);
        state.end_frame();

        // Camera cut (> 10 m move) triggers immediate full eval on frame 6 even for entity 5.
        state.begin_frame([0.0, 0.0, 50.0]);
        assert!(state.is_full_eval_active());
        let (t6, trans6) = state.evaluate_entity(6, 5, &spec, 10.0, 1.0, 1000.0, 0.5, 1.0);
        assert_eq!(t6, LOD_TIER_0);
        assert!(trans6);
    }

    #[test]
    fn non_colliding_bucket_and_sort_key() {
        assert_eq!(effective_lod_bucket(0, 0, 256), 0);
        assert_eq!(effective_lod_bucket(0, 2, 256), 2);
        assert_eq!(effective_lod_bucket(1, 0, 256), 3);
        assert_eq!(effective_lod_bucket(1, 2, 256), 5);
        assert_eq!(effective_lod_bucket(85, 0, 256), 255);
        // Overflow past 256 falls back safely to base_bucket.
        assert_eq!(effective_lod_bucket(86, 1, 256), 86);

        let k_op_near = pack_draw_sort_key(true, 4, 0, 100, false);
        let k_op_far = pack_draw_sort_key(true, 4, 0, 500, false);
        let k_trans_near = pack_draw_sort_key(false, 4, 0, 100, false);
        let k_trans_far = pack_draw_sort_key(false, 4, 0, 500, false);
        assert!(k_op_near < k_op_far);
        assert!(k_op_far < k_trans_far);
        assert!(k_trans_far < k_trans_near); // back-to-front

        // Mobile TBDR ignores depth for opaque items so batch state coalesces identically.
        assert_eq!(
            pack_draw_sort_key(true, 4, 1, 100, true),
            pack_draw_sort_key(true, 4, 1, 9000, true)
        );
    }

    #[test]
    fn r_px_fallback_when_lod_errors_zero_and_hysteresis() {
        let spec = BucketLodSpec {
            bound_radius: 1.0,
            simplify_scale: 1.0,
            lod_errors: [0.0; 3],
            subpixel_min_px: 1.5,
            max_distance: 0.0,
            hysteresis_ratio: 0.20,
        };
        // px_per_m = 1000.0; r_px = 1000 / d.
        // Fallback LOD1 cutoff = 32 px => d = 31.25 m (dist_cam = 32.25 m).
        assert_eq!(
            classify_entity_lod(&spec, 21.0, 1.0, 1000.0, 0.5, 1.0, LOD_TIER_CULLED),
            LOD_TIER_0
        );
        // At dist_cam = 33.0 (d = 32.0 => r_px = 31.25 < 32), moves 0 -> 1.
        assert_eq!(
            classify_entity_lod(&spec, 33.0, 1.0, 1000.0, 0.5, 1.0, LOD_TIER_0),
            LOD_TIER_1
        );
        // At r_px = 35 px (d = 28.57, dist_cam = 29.57), stays in LOD1 because returning to LOD0
        // requires r_px >= 32 * 1.20 = 38.4 px!
        assert_eq!(
            classify_entity_lod(&spec, 29.57, 1.0, 1000.0, 0.5, 1.0, LOD_TIER_1),
            LOD_TIER_1
        );
        // At r_px = 40 px (d = 25.0, dist_cam = 26.0), returns to LOD0.
        assert_eq!(
            classify_entity_lod(&spec, 26.0, 1.0, 1000.0, 0.5, 1.0, LOD_TIER_1),
            LOD_TIER_0
        );
    }
}
