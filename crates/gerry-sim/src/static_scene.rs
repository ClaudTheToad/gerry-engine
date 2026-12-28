//! Unified `StaticScene` & GCOL v1 Binary Container Loader/Validator.
//!
//! Feeds a single set of `SharedShape`s and world-space AABBs to BOTH:
//! - Rapier (`dim3`: Box/OBB, TriMesh w/ `FIX_INTERNAL_EDGES` for `SMOOTH` else `empty()`,
//!   ConvexMesh; `dim2`: Box, Polyline2D, ConvexPoly2D), and
//! - The 2-level acoustic occlusion BVH (with `LeafGeom::Aabb` fast path preserving
//!   bitwise-identical equivalence on the default 24-box arena), plus shared conservative
//!   solid-grid rasterization for navigation and projectile collision.

use crate::physics::{ray_intersect_aabb_3d, AcousticRayHit};
#[cfg(feature = "dim3")]
use gerry_abi::GCOL_SHAPE_FLAG_SMOOTH;
use gerry_abi::{
    gcol_compute_blob_hash, GcolBox, GcolHeader, GcolMaterial, GcolSectionEntry, GcolShape,
    SceneInfo, StaticBoxColliderDesc, GCOL_FLAG_DIM2, GCOL_HEADER_BYTES,
    GCOL_MAT_FLAG_ENCLOSURE_WALL, GCOL_MAX_BLOB_BYTES, GCOL_MAX_HULL_VERTS, GCOL_MAX_MATERIALS,
    GCOL_MAX_SECTIONS, GCOL_MAX_SHAPES, GCOL_MAX_TRIS, GCOL_NO_BOX_REF, GCOL_SHAPE_BOX,
    GCOL_SHAPE_CONVEX_POLY2D, GCOL_SHAPE_FLAG_ACOUSTIC, GCOL_SHAPE_FLAG_AXIS_ALIGNED,
    GCOL_SHAPE_FLAG_PHYS, GCOL_SHAPE_FLAG_SENSOR, GCOL_SHAPE_FLAG_START_DISABLED,
    GCOL_SHAPE_FLAG_TOGGLEABLE, GCOL_SHAPE_HULL, GCOL_SHAPE_POLYLINE2D, GCOL_SHAPE_TRIMESH,
    GCOL_STATUS_BAD_HASH, GCOL_STATUS_BAD_INDEX, GCOL_STATUS_BAD_MAGIC, GCOL_STATUS_BAD_SECTION,
    GCOL_STATUS_BAD_VERSION, GCOL_STATUS_DEGENERATE, GCOL_STATUS_DIM_MISMATCH,
    GCOL_STATUS_LIMIT_EXCEEDED, GCOL_STATUS_NON_FINITE, GCOL_STATUS_OK, GCOL_STATUS_SIZE_MISMATCH,
    GCOL_TAG_BOXS, GCOL_TAG_GRID, GCOL_TAG_INDX, GCOL_TAG_MATL, GCOL_TAG_SHAP, GCOL_TAG_VERT,
    NAV_WALL, STATIC_BOX_CAPACITY, STATIC_MAT_COVER, STATIC_MAT_DOOR, STATIC_MAT_FLOOR,
    STATIC_MAT_OCCLUSION_WALL, STATIC_MAT_PILLAR, STATIC_SCENE_BOX_COUNT,
};
use std::sync::Arc;

#[cfg(feature = "dim3")]
use parry3d::{
    bounding_volume::Aabb,
    math::{Pose, Vector},
    partitioning::{Bvh, BvhBuildStrategy},
    query::{PointQuery, Ray, RayCullingMode},
    shape::SharedShape,
};

#[cfg(all(feature = "dim2", not(feature = "dim3")))]
use parry2d::{
    bounding_volume::Aabb,
    math::{Pose, Vector},
    partitioning::{Bvh, BvhBuildStrategy},
    query::{PointQuery, Ray},
    shape::SharedShape,
};

/// Reads an unaligned plain-old-data GCOL record safely from a bounds-checked byte slice.
#[inline(always)]
fn read_unaligned_struct<T: Copy>(bytes: &[u8]) -> T {
    debug_assert!(bytes.len() >= core::mem::size_of::<T>());
    // SAFETY: Caller has bounds-checked `bytes.len() >= size_of::<T>()` and `T` is a `Copy` POD ABI struct.
    unsafe { core::ptr::read_unaligned(bytes.as_ptr() as *const T) }
}

/// Maximum finite coordinate magnitude accepted in a GCOL blob (`1e5 m`).
const MAX_GCOL_COORD: f32 = 1.0e5;

/// Canonical ground plane axes per build / scene.
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub enum GroundPlane {
    /// 3D world and legacy 2D default arena: ground coordinates `(x, z)`, height axis `y`.
    Xz,
    /// Authored DIM2 scene (`GCOL_FLAG_DIM2`): ground coordinates `(x, y)`.
    Xy,
}

impl GroundPlane {
    #[inline(always)]
    pub const fn axes(self) -> [usize; 2] {
        match self {
            GroundPlane::Xz => [0, 2],
            GroundPlane::Xy => [0, 1],
        }
    }
}

/// Runtime surface material combining acoustic and Rapier physics parameters.
#[derive(Copy, Clone, Debug)]
pub struct StaticMaterial {
    pub absorption: f32,
    pub tau_mm: u16,
    pub friction: f32,
    pub restitution: f32,
    pub surface_class: u8,
    pub is_enclosure_wall: bool,
    pub name_hash: u32,
}

impl Default for StaticMaterial {
    #[inline]
    fn default() -> Self {
        Self {
            absorption: 0.5,
            tau_mm: 0,
            friction: 0.75,
            restitution: 0.20,
            surface_class: 0,
            is_enclosure_wall: false,
            name_hash: 0,
        }
    }
}

/// Acoustic/physics leaf geometry backing each static shape in [`StaticScene`].
#[derive(Clone)]
pub enum LeafGeom {
    /// Axis-aligned box fast path (used by default 24-box arena and `AXIS_ALIGNED` boxes).
    Aabb {
        min: [f32; 3],
        max: [f32; 3],
        center: [f32; 3],
        shape: SharedShape,
    },
    /// Oriented box (`dim3` quaternion or `dim2` planar angle).
    #[cfg(feature = "dim3")]
    Obb {
        center: [f32; 3],
        half_extents: [f32; 3],
        rot: glam::Quat,
        inv_rot: glam::Quat,
        shape: SharedShape,
    },
    /// Oriented 2D box (`dim2` planar angle).
    #[cfg(all(feature = "dim2", not(feature = "dim3")))]
    Obb {
        center: [f32; 3],
        half_extents: [f32; 3],
        angle_rad: f32,
        cos_a: f32,
        sin_a: f32,
        shape: SharedShape,
    },
    /// World-space `SharedShape` (`TriMesh` / `ConvexPolyhedron` in 3D; `Polyline` / `ConvexPolygon` in 2D).
    Shape(SharedShape),
}

/// Single static shape entry inside [`StaticSceneData`].
#[derive(Clone)]
pub struct StaticShape {
    pub name_hash: u32,
    pub kind: u8,
    pub material_id: u8,
    pub flags: u16,
    pub group_id: u16,
    pub thickness_override_mm: u16,
    pub aabb_min: [f32; 3],
    pub aabb_max: [f32; 3],
    pub box_center: [f32; 3],
    pub box_half_extents: [f32; 3],
    pub geom: LeafGeom,
}

impl StaticShape {
    #[inline]
    pub fn rapier_shape(&self) -> &SharedShape {
        match &self.geom {
            LeafGeom::Aabb { shape, .. } => shape,
            LeafGeom::Obb { shape, .. } => shape,
            LeafGeom::Shape(shape) => shape,
        }
    }

    #[cfg(feature = "dim3")]
    #[inline]
    pub fn rapier_pose(&self) -> Pose {
        match &self.geom {
            LeafGeom::Aabb { center, .. } => Pose::translation(center[0], center[1], center[2]),
            LeafGeom::Obb { center, rot, .. } => Pose::from_parts(
                Vector::new(center[0], center[1], center[2]),
                parry3d::math::Rotation::from_xyzw(rot.x, rot.y, rot.z, rot.w),
            ),
            LeafGeom::Shape(_) => Pose::IDENTITY,
        }
    }

    #[cfg(all(feature = "dim2", not(feature = "dim3")))]
    #[inline]
    pub fn rapier_pose(&self) -> Pose {
        match &self.geom {
            LeafGeom::Aabb { center, .. } => Pose::translation(center[0], center[1]),
            LeafGeom::Obb {
                center, angle_rad, ..
            } => Pose::new(Vector::new(center[0], center[1]), *angle_rad),
            LeafGeom::Shape(_) => Pose::IDENTITY,
        }
    }
}

/// Immutable geometry + BVH payload shared via `Arc` across `sim_init()` resets.
pub struct StaticSceneData {
    pub shapes: Vec<StaticShape>,
    pub materials: [StaticMaterial; GCOL_MAX_MATERIALS],
    pub material_count: usize,
    pub bvh: Bvh,
    pub ground_plane: GroundPlane,
    pub is_dim2_scene: bool,
    pub info: SceneInfo,
    pub has_non_box_thickness: bool,
    pub initial_enabled: [u64; 16],
    pub initial_gain_q8: [u8; GCOL_MAX_SHAPES],
}

/// Unified static scene shared by Rapier, acoustic BVH rays, and navigation rasterization.
#[derive(Clone)]
pub struct StaticScene {
    data: Arc<StaticSceneData>,
    enabled: [u64; 16],
    gain_q8: [u8; GCOL_MAX_SHAPES],
    epoch: u32,
    dirty_aabb: Option<[f32; 6]>,
}

/// Exact Kay-Kajiya ray vs AABB slab returning `(tmin, tmax)` when intersecting `[0, max_toi]`.
#[inline(always)]
pub fn ray_intersect_aabb_interval_3d(
    origin: [f32; 3],
    dir: [f32; 3],
    min: [f32; 3],
    max: [f32; 3],
    max_toi: f32,
) -> Option<(f32, f32)> {
    let mut tmin = 0.0f32;
    let mut tmax = max_toi;

    for a in 0..3 {
        let d = dir[a];
        if d.abs() < 1.0e-8 {
            if origin[a] < min[a] || origin[a] > max[a] {
                return None;
            }
        } else {
            let inv_d = 1.0 / d;
            let mut t1 = (min[a] - origin[a]) * inv_d;
            let mut t2 = (max[a] - origin[a]) * inv_d;
            if t1 > t2 {
                core::mem::swap(&mut t1, &mut t2);
            }
            tmin = tmin.max(t1);
            tmax = tmax.min(t2);
            if tmin > tmax {
                return None;
            }
        }
    }

    Some((tmin, tmax))
}

/// Same Kay-Kajiya interval slab intersection restricted to 2D `(x, y)` for `DIM2` scenes.
#[cfg(all(feature = "dim2", not(feature = "dim3")))]
#[inline(always)]
fn ray_intersect_aabb_interval_2d(
    origin: [f32; 2],
    dir: [f32; 2],
    min: [f32; 2],
    max: [f32; 2],
    max_toi: f32,
) -> Option<(f32, f32)> {
    let mut tmin = 0.0f32;
    let mut tmax = max_toi;

    for a in 0..2 {
        let d = dir[a];
        if d.abs() < 1.0e-8 {
            if origin[a] < min[a] || origin[a] > max[a] {
                return None;
            }
        } else {
            let inv_d = 1.0 / d;
            let mut t1 = (min[a] - origin[a]) * inv_d;
            let mut t2 = (max[a] - origin[a]) * inv_d;
            if t1 > t2 {
                core::mem::swap(&mut t1, &mut t2);
            }
            tmin = tmin.max(t1);
            tmax = tmax.min(t2);
            if tmin > tmax {
                return None;
            }
        }
    }

    Some((tmin, tmax))
}

impl StaticScene {
    /// Constructs an empty default [`StaticScene`] using minimal capacity (no shapes).
    pub fn empty() -> Self {
        Self {
            data: Arc::new(StaticSceneData {
                shapes: Vec::new(),
                materials: [StaticMaterial::default(); GCOL_MAX_MATERIALS],
                material_count: 0,
                bvh: Bvh::new(),
                ground_plane: GroundPlane::Xz,
                is_dim2_scene: false,
                info: SceneInfo::zeroed(),
                has_non_box_thickness: false,
                initial_enabled: [0; 16],
                initial_gain_q8: [255; GCOL_MAX_SHAPES],
            }),
            enabled: [0; 16],
            gain_q8: [255; GCOL_MAX_SHAPES],
            epoch: 0,
            dirty_aabb: None,
        }
    }

    /// Builds the default 24-box stress arena using the `LeafGeom::Aabb` fast path so both
    /// Rapier colliders and acoustic BVH queries match the legacy implementation bit-for-bit.
    #[inline(never)]
    pub fn from_default_boxes(boxes: &[StaticBoxColliderDesc; STATIC_SCENE_BOX_COUNT]) -> Self {
        let mut shapes = Vec::with_capacity(STATIC_SCENE_BOX_COUNT);
        let mut materials = [StaticMaterial::default(); GCOL_MAX_MATERIALS];
        let mut aabbs = Vec::with_capacity(STATIC_SCENE_BOX_COUNT);
        let mut initial_enabled = [0u64; 16];
        let mut initial_gain_q8 = [0u8; GCOL_MAX_SHAPES];

        for (i, sb) in boxes.iter().enumerate() {
            let c = sb.center;
            let h = sb.half_extents;
            let min = [c[0] - h[0], c[1] - h[1], c[2] - h[2]];
            let max = [c[0] + h[0], c[1] + h[1], c[2] + h[2]];
            let is_wall = (sb.meta[0] - STATIC_MAT_OCCLUSION_WALL).abs() < 0.1;

            materials[i] = StaticMaterial {
                absorption: sb.meta[1],
                tau_mm: 0,
                friction: 0.75,
                restitution: 0.20,
                surface_class: sb.meta[0].round().clamp(0.0, 255.0) as u8,
                is_enclosure_wall: is_wall,
                name_hash: i as u32,
            };

            #[cfg(feature = "dim3")]
            let shared = SharedShape::cuboid(h[0], h[1], h[2]);
            #[cfg(all(feature = "dim2", not(feature = "dim3")))]
            let shared = SharedShape::cuboid(h[0], h[1]);

            #[cfg(feature = "dim3")]
            aabbs.push(Aabb::new(
                Vector::new(min[0], min[1], min[2]),
                Vector::new(max[0], max[1], max[2]),
            ));
            #[cfg(all(feature = "dim2", not(feature = "dim3")))]
            aabbs.push(Aabb::new(
                Vector::new(min[0], min[2]),
                Vector::new(max[0], max[2]),
            ));

            shapes.push(StaticShape {
                name_hash: i as u32,
                kind: GCOL_SHAPE_BOX,
                material_id: i as u8,
                flags: GCOL_SHAPE_FLAG_PHYS
                    | GCOL_SHAPE_FLAG_ACOUSTIC
                    | GCOL_SHAPE_FLAG_AXIS_ALIGNED,
                group_id: 0,
                thickness_override_mm: 0,
                aabb_min: min,
                aabb_max: max,
                box_center: c,
                box_half_extents: h,
                geom: LeafGeom::Aabb {
                    min,
                    max,
                    center: c,
                    shape: shared,
                },
            });
            initial_enabled[i >> 6] |= 1u64 << (i & 63);
            initial_gain_q8[i] = 255;
        }

        let bvh = Bvh::from_leaves(BvhBuildStrategy::Ploc, &aabbs);
        let info = SceneInfo {
            status: GCOL_STATUS_OK,
            shape_count: STATIC_SCENE_BOX_COUNT as u32,
            tri_count: 0,
            hull_count: 0,
            box_count: STATIC_SCENE_BOX_COUNT as u16,
            heap_est_bytes: (shapes.len() * core::mem::size_of::<StaticShape>() + aabbs.len() * 80)
                as u32,
            hash_lo: 0,
            hash_hi: 0,
            epoch: 0,
        };

        let data = Arc::new(StaticSceneData {
            shapes,
            materials,
            material_count: STATIC_SCENE_BOX_COUNT,
            bvh,
            ground_plane: GroundPlane::Xz,
            is_dim2_scene: false,
            info,
            has_non_box_thickness: false,
            initial_enabled,
            initial_gain_q8,
        });

        Self {
            enabled: data.initial_enabled,
            gain_q8: data.initial_gain_q8,
            data,
            epoch: 0,
            dirty_aabb: None,
        }
    }

    /// Builds a configured [`StaticScene`] from arbitrary `(StaticBoxColliderDesc, shape_flags, group_id)`
    /// box tuples (used by the Vertical Slice `"THE VAULT DOOR"`), sharing the unified BVH, Rapier,
    /// acoustic enclosure-wall (`STATIC_MAT_OCCLUSION_WALL` | `STATIC_MAT_DOOR`), and nav pipeline.
    #[inline(never)]
    pub fn from_boxes_configured(boxes: &[(StaticBoxColliderDesc, u16, u16)]) -> Self {
        let count = boxes.len().min(GCOL_MAX_SHAPES);
        let mut shapes = Vec::with_capacity(count);
        let mut materials = [StaticMaterial::default(); GCOL_MAX_MATERIALS];
        let mut aabbs = Vec::with_capacity(count);
        let mut initial_enabled = [0u64; 16];
        let mut initial_gain_q8 = [0u8; GCOL_MAX_SHAPES];

        for (i, &(sb, extra_flags, group_id)) in boxes[..count].iter().enumerate() {
            let c = sb.center;
            let h = sb.half_extents;
            let min = [c[0] - h[0], c[1] - h[1], c[2] - h[2]];
            let max = [c[0] + h[0], c[1] + h[1], c[2] + h[2]];
            let is_wall = (sb.meta[0] - STATIC_MAT_OCCLUSION_WALL).abs() < 0.1
                || (sb.meta[0] - STATIC_MAT_DOOR).abs() < 0.1;

            let mat_idx = i.min(GCOL_MAX_MATERIALS - 1);
            materials[mat_idx] = StaticMaterial {
                absorption: sb.meta[1].clamp(0.0, 1.0),
                tau_mm: 0,
                friction: 0.75,
                restitution: 0.15,
                surface_class: sb.meta[0].round().clamp(0.0, 255.0) as u8,
                is_enclosure_wall: is_wall,
                name_hash: i as u32,
            };

            #[cfg(feature = "dim3")]
            let shared = SharedShape::cuboid(h[0], h[1], h[2]);
            #[cfg(all(feature = "dim2", not(feature = "dim3")))]
            let shared = SharedShape::cuboid(h[0], h[1]);

            #[cfg(feature = "dim3")]
            aabbs.push(Aabb::new(
                Vector::new(min[0], min[1], min[2]),
                Vector::new(max[0], max[1], max[2]),
            ));
            #[cfg(all(feature = "dim2", not(feature = "dim3")))]
            aabbs.push(Aabb::new(
                Vector::new(min[0], min[2]),
                Vector::new(max[0], max[2]),
            ));

            shapes.push(StaticShape {
                name_hash: i as u32,
                kind: GCOL_SHAPE_BOX,
                material_id: mat_idx as u8,
                flags: extra_flags
                    | GCOL_SHAPE_FLAG_PHYS
                    | GCOL_SHAPE_FLAG_ACOUSTIC
                    | GCOL_SHAPE_FLAG_AXIS_ALIGNED,
                group_id,
                thickness_override_mm: 0,
                aabb_min: min,
                aabb_max: max,
                box_center: c,
                box_half_extents: h,
                geom: LeafGeom::Aabb {
                    min,
                    max,
                    center: c,
                    shape: shared,
                },
            });
            initial_enabled[i >> 6] |= 1u64 << (i & 63);
            initial_gain_q8[i] = 255;
        }

        let bvh = Bvh::from_leaves(BvhBuildStrategy::Ploc, &aabbs);
        let info = SceneInfo {
            status: GCOL_STATUS_OK,
            shape_count: count as u32,
            tri_count: 0,
            hull_count: 0,
            box_count: count as u16,
            heap_est_bytes: (shapes.len() * core::mem::size_of::<StaticShape>() + aabbs.len() * 80)
                as u32,
            hash_lo: 0,
            hash_hi: 0,
            epoch: 0,
        };

        let data = Arc::new(StaticSceneData {
            shapes,
            materials,
            material_count: count.min(GCOL_MAX_MATERIALS),
            bvh,
            ground_plane: GroundPlane::Xz,
            is_dim2_scene: false,
            info,
            has_non_box_thickness: false,
            initial_enabled,
            initial_gain_q8,
        });

        Self {
            enabled: data.initial_enabled,
            gain_q8: data.initial_gain_q8,
            data,
            epoch: 0,
            dirty_aabb: None,
        }
    }

    /// Validates and constructs a [`StaticScene`] from a staged GCOL v1 binary blob.
    /// Never panics on malformed input; returns deterministic `GCOL_STATUS_*` (`1..=11`) on error.
    #[inline(never)]
    pub fn from_gcol(blob: &[u8]) -> Result<Self, u32> {
        let len = blob.len();
        if !(GCOL_HEADER_BYTES..=GCOL_MAX_BLOB_BYTES).contains(&len) {
            return Err(GCOL_STATUS_SIZE_MISMATCH);
        }

        let hdr: GcolHeader = read_unaligned_struct(&blob[..GCOL_HEADER_BYTES]);
        if hdr.magic != gerry_abi::GCOL_MAGIC {
            return Err(GCOL_STATUS_BAD_MAGIC);
        }
        if hdr.version_major != gerry_abi::GCOL_VERSION_MAJOR {
            return Err(GCOL_STATUS_BAD_VERSION);
        }
        if (hdr.total_bytes as usize) != len
            || (hdr.header_bytes as usize) < GCOL_HEADER_BYTES
            || (hdr.header_bytes as usize) > len
        {
            return Err(GCOL_STATUS_SIZE_MISMATCH);
        }
        if hdr.version_minor == 0 && hdr._reserved != 0 {
            return Err(GCOL_STATUS_BAD_VERSION);
        }

        let expected_hash = gcol_compute_blob_hash(blob);
        if hdr.payload_hash != expected_hash {
            return Err(GCOL_STATUS_BAD_HASH);
        }

        let sec_count = hdr.section_count as usize;
        if sec_count > GCOL_MAX_SECTIONS {
            return Err(GCOL_STATUS_LIMIT_EXCEEDED);
        }

        let dir_start = hdr.header_bytes as u64;
        let dir_bytes = (sec_count as u64)
            .checked_mul(GcolSectionEntry::SIZE as u64)
            .ok_or(GCOL_STATUS_BAD_SECTION)?;
        let dir_end = dir_start
            .checked_add(dir_bytes)
            .ok_or(GCOL_STATUS_BAD_SECTION)?;
        if dir_end > len as u64 {
            return Err(GCOL_STATUS_BAD_SECTION);
        }

        let is_dim2_blob = (hdr.flags & GCOL_FLAG_DIM2) != 0;

        let mut sec_matl: Option<GcolSectionEntry> = None;
        let mut sec_shap: Option<GcolSectionEntry> = None;
        let mut sec_boxs: Option<GcolSectionEntry> = None;
        let mut sec_vert: Option<GcolSectionEntry> = None;
        let mut sec_indx: Option<GcolSectionEntry> = None;

        let mut prev_end = dir_end;
        let mut prev_rank: i32 = -1;

        for s_idx in 0..sec_count {
            let off = (dir_start as usize) + s_idx * GcolSectionEntry::SIZE;
            let entry: GcolSectionEntry =
                read_unaligned_struct(&blob[off..off + GcolSectionEntry::SIZE]);
            let sec_off = entry.offset as u64;
            let sec_sz = entry.size as u64;
            if (sec_off & 15) != 0 || sec_off < prev_end {
                return Err(GCOL_STATUS_BAD_SECTION);
            }
            let sec_end = sec_off.checked_add(sec_sz).ok_or(GCOL_STATUS_BAD_SECTION)?;
            if sec_end > len as u64 {
                return Err(GCOL_STATUS_BAD_SECTION);
            }
            prev_end = sec_end;

            let rank = match entry.tag {
                GCOL_TAG_MATL => {
                    if sec_matl.is_some() {
                        return Err(GCOL_STATUS_BAD_SECTION);
                    }
                    let req = (entry.count as u64)
                        .checked_mul(GcolMaterial::SIZE as u64)
                        .ok_or(GCOL_STATUS_BAD_SECTION)?;
                    if sec_sz != req {
                        return Err(GCOL_STATUS_BAD_SECTION);
                    }
                    sec_matl = Some(entry);
                    0
                }
                GCOL_TAG_SHAP => {
                    if sec_shap.is_some() {
                        return Err(GCOL_STATUS_BAD_SECTION);
                    }
                    let req = (entry.count as u64)
                        .checked_mul(GcolShape::SIZE as u64)
                        .ok_or(GCOL_STATUS_BAD_SECTION)?;
                    if sec_sz != req || entry.count != hdr.shape_count {
                        return Err(GCOL_STATUS_BAD_SECTION);
                    }
                    sec_shap = Some(entry);
                    1
                }
                GCOL_TAG_BOXS => {
                    if sec_boxs.is_some() {
                        return Err(GCOL_STATUS_BAD_SECTION);
                    }
                    let req = (entry.count as u64)
                        .checked_mul(GcolBox::SIZE as u64)
                        .ok_or(GCOL_STATUS_BAD_SECTION)?;
                    if sec_sz != req {
                        return Err(GCOL_STATUS_BAD_SECTION);
                    }
                    sec_boxs = Some(entry);
                    2
                }
                GCOL_TAG_VERT => {
                    if sec_vert.is_some() {
                        return Err(GCOL_STATUS_BAD_SECTION);
                    }
                    let stride = if is_dim2_blob { 8u64 } else { 12u64 };
                    let req = (entry.count as u64)
                        .checked_mul(stride)
                        .ok_or(GCOL_STATUS_BAD_SECTION)?;
                    if sec_sz < req || (sec_sz - req) >= 16 {
                        return Err(GCOL_STATUS_BAD_SECTION);
                    }
                    sec_vert = Some(entry);
                    3
                }
                GCOL_TAG_INDX => {
                    if sec_indx.is_some() {
                        return Err(GCOL_STATUS_BAD_SECTION);
                    }
                    let req = (entry.count as u64)
                        .checked_mul(2u64)
                        .ok_or(GCOL_STATUS_BAD_SECTION)?;
                    if sec_sz < req || (sec_sz - req) >= 16 {
                        return Err(GCOL_STATUS_BAD_SECTION);
                    }
                    sec_indx = Some(entry);
                    4
                }
                GCOL_TAG_GRID => 5,
                _ => {
                    if hdr.version_minor == 0 {
                        return Err(GCOL_STATUS_BAD_SECTION);
                    }
                    continue;
                }
            };

            if rank <= prev_rank {
                return Err(GCOL_STATUS_BAD_SECTION);
            }
            prev_rank = rank;
        }

        let matl_sec = sec_matl.ok_or(GCOL_STATUS_BAD_SECTION)?;
        let shap_sec = sec_shap.ok_or(GCOL_STATUS_BAD_SECTION)?;

        let matl_count = matl_sec.count as usize;
        let shape_count = shap_sec.count as usize;
        if matl_count == 0 || matl_count > GCOL_MAX_MATERIALS || shape_count > GCOL_MAX_SHAPES {
            return Err(GCOL_STATUS_LIMIT_EXCEEDED);
        }

        let boxs_count = sec_boxs.map_or(0, |s| s.count as usize);
        let vert_count_total = sec_vert.map_or(0, |s| s.count as usize);
        let indx_count_total = sec_indx.map_or(0, |s| s.count as usize);

        // Parse & validate MATL table
        let mut materials = [StaticMaterial::default(); GCOL_MAX_MATERIALS];
        for (i, mat_slot) in materials.iter_mut().take(matl_count).enumerate() {
            let off = (matl_sec.offset as usize) + i * GcolMaterial::SIZE;
            let gm: GcolMaterial = read_unaligned_struct(&blob[off..off + GcolMaterial::SIZE]);
            if hdr.version_minor == 0 && gm._reserved != 0 {
                return Err(GCOL_STATUS_BAD_SECTION);
            }
            *mat_slot = StaticMaterial {
                absorption: (gm.absorption_u16 as f32) * (1.0 / 65535.0),
                tau_mm: gm.tau_mm,
                friction: (gm.friction_u8 as f32) * 0.01,
                restitution: (gm.restitution_u8 as f32) * (1.0 / 255.0),
                surface_class: gm.surface_class,
                is_enclosure_wall: (gm.mat_flags & GCOL_MAT_FLAG_ENCLOSURE_WALL) != 0,
                name_hash: gm.name_hash,
            };
        }

        // First validate header world AABB finiteness
        for &c in hdr.world_aabb_min.iter().chain(hdr.world_aabb_max.iter()) {
            if !c.is_finite() || c.abs() > MAX_GCOL_COORD {
                return Err(GCOL_STATUS_NON_FINITE);
            }
        }

        // Validate SHAP dimension compatibility, limits, and indices before Parry allocations
        let mut total_tris: u64 = 0;
        let mut box_count: u16 = 0;
        let mut hull_count: u16 = 0;
        let mut raw_shapes = Vec::with_capacity(shape_count);
        let mut any_non_box = false;

        for i in 0..shape_count {
            let off = (shap_sec.offset as usize) + i * GcolShape::SIZE;
            let gs: GcolShape = read_unaligned_struct(&blob[off..off + GcolShape::SIZE]);
            if hdr.version_minor == 0 && (gs._reserved0 != 0 || gs._reserved1 != 0) {
                return Err(GCOL_STATUS_BAD_SECTION);
            }

            if gs.kind != GCOL_SHAPE_BOX {
                any_non_box = true;
            }
            match gs.kind {
                GCOL_SHAPE_BOX => box_count = box_count.saturating_add(1),
                GCOL_SHAPE_HULL => hull_count = hull_count.saturating_add(1),
                GCOL_SHAPE_TRIMESH | GCOL_SHAPE_POLYLINE2D | GCOL_SHAPE_CONVEX_POLY2D => {}
                _ => return Err(GCOL_STATUS_DIM_MISMATCH),
            }

            #[cfg(feature = "dim3")]
            {
                if is_dim2_blob {
                    return Err(GCOL_STATUS_DIM_MISMATCH);
                }
                if !matches!(
                    gs.kind,
                    GCOL_SHAPE_BOX | GCOL_SHAPE_TRIMESH | GCOL_SHAPE_HULL
                ) {
                    return Err(GCOL_STATUS_DIM_MISMATCH);
                }
            }

            #[cfg(all(feature = "dim2", not(feature = "dim3")))]
            {
                if is_dim2_blob {
                    if !matches!(
                        gs.kind,
                        GCOL_SHAPE_BOX | GCOL_SHAPE_POLYLINE2D | GCOL_SHAPE_CONVEX_POLY2D
                    ) {
                        return Err(GCOL_STATUS_DIM_MISMATCH);
                    }
                } else if gs.kind != GCOL_SHAPE_BOX {
                    return Err(GCOL_STATUS_DIM_MISMATCH);
                }
            }

            if gs.kind == GCOL_SHAPE_TRIMESH || gs.kind == GCOL_SHAPE_HULL {
                if !gs.idx_count.is_multiple_of(3) {
                    return Err(GCOL_STATUS_BAD_INDEX);
                }
                total_tris = total_tris
                    .checked_add((gs.idx_count / 3) as u64)
                    .ok_or(GCOL_STATUS_LIMIT_EXCEEDED)?;
                if total_tris > GCOL_MAX_TRIS as u64 {
                    return Err(GCOL_STATUS_LIMIT_EXCEEDED);
                }
            }
            if gs.vert_count > 65_535 {
                return Err(GCOL_STATUS_LIMIT_EXCEEDED);
            }
            if gs.kind == GCOL_SHAPE_HULL && gs.vert_count > GCOL_MAX_HULL_VERTS as u32 {
                return Err(GCOL_STATUS_LIMIT_EXCEEDED);
            }

            if (gs.material_id as usize) >= matl_count {
                return Err(GCOL_STATUS_BAD_INDEX);
            }
            if gs.kind == GCOL_SHAPE_BOX {
                if gs.box_ref == GCOL_NO_BOX_REF || (gs.box_ref as usize) >= boxs_count {
                    return Err(GCOL_STATUS_BAD_INDEX);
                }
            } else {
                if gs.box_ref != GCOL_NO_BOX_REF {
                    return Err(GCOL_STATUS_BAD_INDEX);
                }
                let v_end = (gs.vert_first as u64)
                    .checked_add(gs.vert_count as u64)
                    .ok_or(GCOL_STATUS_BAD_INDEX)?;
                let i_end = (gs.idx_first as u64)
                    .checked_add(gs.idx_count as u64)
                    .ok_or(GCOL_STATUS_BAD_INDEX)?;
                if v_end > vert_count_total as u64 || i_end > indx_count_total as u64 {
                    return Err(GCOL_STATUS_BAD_INDEX);
                }
            }

            raw_shapes.push(gs);
        }

        // Note: on dim2 with a boxes-only DIM3 blob, any_non_box is already false (checked above).
        let _ = any_non_box;

        // Validate all BOXS entries (non-finite & degenerate)
        let mut raw_boxes = Vec::with_capacity(boxs_count);
        if let Some(boxs_sec) = sec_boxs {
            for i in 0..boxs_count {
                let off = (boxs_sec.offset as usize) + i * GcolBox::SIZE;
                let gb: GcolBox = read_unaligned_struct(&blob[off..off + GcolBox::SIZE]);
                if hdr.version_minor == 0 && gb._reserved != 0 {
                    return Err(GCOL_STATUS_BAD_SECTION);
                }
                for &v in gb
                    .center
                    .iter()
                    .chain(gb.half_extents.iter())
                    .chain(gb.quat_xyzw.iter())
                    .chain(core::iter::once(&gb.angle_rad))
                {
                    if !v.is_finite() || v.abs() > MAX_GCOL_COORD {
                        return Err(GCOL_STATUS_NON_FINITE);
                    }
                }
                if gb.half_extents[0] <= 0.0 || gb.half_extents[1] <= 0.0 {
                    return Err(GCOL_STATUS_DEGENERATE);
                }
                if !is_dim2_blob && gb.half_extents[2] <= 0.0 {
                    return Err(GCOL_STATUS_DEGENERATE);
                }
                let q_sq = gb.quat_xyzw[0] * gb.quat_xyzw[0]
                    + gb.quat_xyzw[1] * gb.quat_xyzw[1]
                    + gb.quat_xyzw[2] * gb.quat_xyzw[2]
                    + gb.quat_xyzw[3] * gb.quat_xyzw[3];
                if q_sq < 1.0e-6 {
                    return Err(GCOL_STATUS_DEGENERATE);
                }
                raw_boxes.push(gb);
            }
        }

        // Validate all VERT coordinates upfront before any Parry call
        let vert_stride = if is_dim2_blob { 8usize } else { 12usize };
        let vert_base = sec_vert.map_or(0, |s| s.offset as usize);
        if let Some(vsec) = sec_vert {
            let f_count = vert_count_total * (vert_stride / 4);
            for k in 0..f_count {
                let off = vsec.offset as usize + k * 4;
                let f =
                    f32::from_le_bytes([blob[off], blob[off + 1], blob[off + 2], blob[off + 3]]);
                if !f.is_finite() || f.abs() > MAX_GCOL_COORD {
                    return Err(GCOL_STATUS_NON_FINITE);
                }
            }
        }

        let indx_base = sec_indx.map_or(0, |s| s.offset as usize);

        // Validate per-shape AABBs, indices, and build Parry shapes + BVH
        let mut shapes = Vec::with_capacity(shape_count);
        let mut aabbs = Vec::with_capacity(shape_count);
        let mut initial_enabled = [0u64; 16];
        let mut initial_gain_q8 = [0u8; GCOL_MAX_SHAPES];
        let mut has_non_box_thickness = false;
        let mut heap_est_bytes: usize =
            shape_count * core::mem::size_of::<StaticShape>() + shape_count * 80;

        #[cfg(all(feature = "dim2", not(feature = "dim3")))]
        let is_dim2_scene = is_dim2_blob;
        #[cfg(feature = "dim3")]
        let is_dim2_scene = false;

        let ground_plane = if is_dim2_scene {
            GroundPlane::Xy
        } else {
            GroundPlane::Xz
        };

        for (s_idx, gs) in raw_shapes.iter().enumerate() {
            for &v in gs.aabb_min.iter().chain(gs.aabb_max.iter()) {
                if !v.is_finite() || v.abs() > MAX_GCOL_COORD {
                    return Err(GCOL_STATUS_NON_FINITE);
                }
            }
            if gs.aabb_min[0] > gs.aabb_max[0]
                || gs.aabb_min[1] > gs.aabb_max[1]
                || gs.aabb_min[2] > gs.aabb_max[2]
            {
                return Err(GCOL_STATUS_DEGENERATE);
            }

            let mat = materials[gs.material_id as usize];
            if gs.kind != GCOL_SHAPE_BOX
                && (gs.flags & GCOL_SHAPE_FLAG_ACOUSTIC) != 0
                && mat.tau_mm != 0
                && gs.thickness_override_mm == 0
            {
                has_non_box_thickness = true;
            }

            let (geom, box_center, box_half_extents) = match gs.kind {
                GCOL_SHAPE_BOX => {
                    let gb = raw_boxes[gs.box_ref as usize];
                    let q_len = (gb.quat_xyzw[0] * gb.quat_xyzw[0]
                        + gb.quat_xyzw[1] * gb.quat_xyzw[1]
                        + gb.quat_xyzw[2] * gb.quat_xyzw[2]
                        + gb.quat_xyzw[3] * gb.quat_xyzw[3])
                        .sqrt();
                    let inv_q = 1.0 / q_len;
                    let qx = gb.quat_xyzw[0] * inv_q;
                    let qy = gb.quat_xyzw[1] * inv_q;
                    let qz = gb.quat_xyzw[2] * inv_q;
                    let qw = gb.quat_xyzw[3] * inv_q;
                    let is_identity_rot =
                        (qx.abs() + qy.abs() + qz.abs()) < 1.0e-5 && qw.abs() > 0.9999;
                    let is_aa = ((gs.flags & GCOL_SHAPE_FLAG_AXIS_ALIGNED) != 0 && is_identity_rot)
                        || (is_identity_rot && (!is_dim2_scene || gb.angle_rad.abs() < 1.0e-5));

                    #[cfg(feature = "dim3")]
                    let shape = SharedShape::cuboid(
                        gb.half_extents[0],
                        gb.half_extents[1],
                        gb.half_extents[2],
                    );
                    #[cfg(all(feature = "dim2", not(feature = "dim3")))]
                    let shape = SharedShape::cuboid(gb.half_extents[0], gb.half_extents[1]);

                    let leaf = if is_aa {
                        let min = [
                            gb.center[0] - gb.half_extents[0],
                            gb.center[1] - gb.half_extents[1],
                            gb.center[2] - gb.half_extents[2],
                        ];
                        let max = [
                            gb.center[0] + gb.half_extents[0],
                            gb.center[1] + gb.half_extents[1],
                            gb.center[2] + gb.half_extents[2],
                        ];
                        LeafGeom::Aabb {
                            min,
                            max,
                            center: gb.center,
                            shape,
                        }
                    } else {
                        #[cfg(feature = "dim3")]
                        {
                            let rot = glam::Quat::from_xyzw(qx, qy, qz, qw).normalize();
                            let inv_rot = rot.conjugate();
                            LeafGeom::Obb {
                                center: gb.center,
                                half_extents: gb.half_extents,
                                rot,
                                inv_rot,
                                shape,
                            }
                        }
                        #[cfg(all(feature = "dim2", not(feature = "dim3")))]
                        {
                            let (c, s) = crate::physics::det_cos_sin(gb.angle_rad);
                            LeafGeom::Obb {
                                center: gb.center,
                                half_extents: gb.half_extents,
                                angle_rad: gb.angle_rad,
                                cos_a: c,
                                sin_a: s,
                                shape,
                            }
                        }
                    };
                    (leaf, gb.center, gb.half_extents)
                }

                #[cfg(feature = "dim3")]
                GCOL_SHAPE_TRIMESH | GCOL_SHAPE_HULL => {
                    let vc = gs.vert_count as usize;
                    let ic = gs.idx_count as usize;
                    if (gs.kind == GCOL_SHAPE_TRIMESH && (vc < 3 || ic < 3))
                        || (gs.kind == GCOL_SHAPE_HULL && (vc < 4 || ic < 12))
                    {
                        return Err(GCOL_STATUS_DEGENERATE);
                    }

                    let mut verts = Vec::with_capacity(vc);
                    for v in 0..vc {
                        let off = vert_base + (gs.vert_first as usize + v) * 12;
                        let x = f32::from_le_bytes([
                            blob[off],
                            blob[off + 1],
                            blob[off + 2],
                            blob[off + 3],
                        ]);
                        let y = f32::from_le_bytes([
                            blob[off + 4],
                            blob[off + 5],
                            blob[off + 6],
                            blob[off + 7],
                        ]);
                        let z = f32::from_le_bytes([
                            blob[off + 8],
                            blob[off + 9],
                            blob[off + 10],
                            blob[off + 11],
                        ]);
                        verts.push(Vector::new(x, y, z));
                    }

                    let tri_count = ic / 3;
                    let mut tris = Vec::with_capacity(tri_count);
                    for t in 0..tri_count {
                        let off = indx_base + (gs.idx_first as usize + t * 3) * 2;
                        let i0 = u16::from_le_bytes([blob[off], blob[off + 1]]) as u32;
                        let i1 = u16::from_le_bytes([blob[off + 2], blob[off + 3]]) as u32;
                        let i2 = u16::from_le_bytes([blob[off + 4], blob[off + 5]]) as u32;
                        if i0 >= gs.vert_count || i1 >= gs.vert_count || i2 >= gs.vert_count {
                            return Err(GCOL_STATUS_BAD_INDEX);
                        }
                        if i0 == i1 || i1 == i2 || i2 == i0 {
                            return Err(GCOL_STATUS_DEGENERATE);
                        }
                        let e1 = verts[i1 as usize] - verts[i0 as usize];
                        let e2 = verts[i2 as usize] - verts[i0 as usize];
                        if e1.cross(e2).length_squared() <= 1.0e-16 {
                            return Err(GCOL_STATUS_DEGENERATE);
                        }
                        tris.push([i0, i1, i2]);
                    }

                    let shape = if gs.kind == GCOL_SHAPE_TRIMESH {
                        let tm_flags = if (gs.flags & GCOL_SHAPE_FLAG_SMOOTH) != 0 {
                            parry3d::shape::TriMeshFlags::FIX_INTERNAL_EDGES
                        } else {
                            parry3d::shape::TriMeshFlags::empty()
                        };
                        let sh = SharedShape::trimesh_with_flags(verts, tris, tm_flags)
                            .map_err(|_| GCOL_STATUS_DEGENERATE)?;
                        if let Some(tm) = sh.as_trimesh() {
                            heap_est_bytes += tm.total_memory_size();
                        }
                        sh
                    } else {
                        let sh =
                            SharedShape::convex_mesh(verts, &tris).ok_or(GCOL_STATUS_DEGENERATE)?;
                        heap_est_bytes += vc * 256;
                        sh
                    };

                    let center = [
                        0.5 * (gs.aabb_min[0] + gs.aabb_max[0]),
                        0.5 * (gs.aabb_min[1] + gs.aabb_max[1]),
                        0.5 * (gs.aabb_min[2] + gs.aabb_max[2]),
                    ];
                    let half = [
                        0.5 * (gs.aabb_max[0] - gs.aabb_min[0]),
                        0.5 * (gs.aabb_max[1] - gs.aabb_min[1]),
                        0.5 * (gs.aabb_max[2] - gs.aabb_min[2]),
                    ];
                    (LeafGeom::Shape(shape), center, half)
                }

                #[cfg(all(feature = "dim2", not(feature = "dim3")))]
                GCOL_SHAPE_POLYLINE2D | GCOL_SHAPE_CONVEX_POLY2D => {
                    let vc = gs.vert_count as usize;
                    let ic = gs.idx_count as usize;
                    if gs.kind == GCOL_SHAPE_POLYLINE2D {
                        if vc < 2 || (ic != 0 && (ic & 1) != 0) {
                            return Err(if vc < 2 {
                                GCOL_STATUS_DEGENERATE
                            } else {
                                GCOL_STATUS_BAD_INDEX
                            });
                        }
                    } else {
                        if vc < 3 {
                            return Err(GCOL_STATUS_DEGENERATE);
                        }
                        if ic != 0 {
                            return Err(GCOL_STATUS_BAD_INDEX);
                        }
                    }

                    let mut verts = Vec::with_capacity(vc);
                    for v in 0..vc {
                        let off = vert_base + (gs.vert_first as usize + v) * 8;
                        let x = f32::from_le_bytes([
                            blob[off],
                            blob[off + 1],
                            blob[off + 2],
                            blob[off + 3],
                        ]);
                        let y = f32::from_le_bytes([
                            blob[off + 4],
                            blob[off + 5],
                            blob[off + 6],
                            blob[off + 7],
                        ]);
                        verts.push(Vector::new(x, y));
                    }

                    let shape = if gs.kind == GCOL_SHAPE_POLYLINE2D {
                        let segs = if ic > 0 {
                            let seg_count = ic / 2;
                            let mut s = Vec::with_capacity(seg_count);
                            for k in 0..seg_count {
                                let off = indx_base + (gs.idx_first as usize + k * 2) * 2;
                                let a = u16::from_le_bytes([blob[off], blob[off + 1]]) as u32;
                                let b = u16::from_le_bytes([blob[off + 2], blob[off + 3]]) as u32;
                                if a >= gs.vert_count || b >= gs.vert_count {
                                    return Err(GCOL_STATUS_BAD_INDEX);
                                }
                                if a == b
                                    || (verts[b as usize] - verts[a as usize]).length_squared()
                                        <= 1.0e-12
                                {
                                    return Err(GCOL_STATUS_DEGENERATE);
                                }
                                s.push([a, b]);
                            }
                            Some(s)
                        } else {
                            for k in 0..(vc - 1) {
                                if (verts[k + 1] - verts[k]).length_squared() <= 1.0e-12 {
                                    return Err(GCOL_STATUS_DEGENERATE);
                                }
                            }
                            None
                        };
                        heap_est_bytes += vc * 48;
                        SharedShape::polyline(verts, segs)
                    } else {
                        // Verify strictly CCW convex polygon with positive area before calling Parry
                        let mut area2 = 0.0f32;
                        for k in 0..vc {
                            let p0 = verts[k];
                            let p1 = verts[(k + 1) % vc];
                            let p2 = verts[(k + 2) % vc];
                            area2 += p0.x * p1.y - p1.x * p0.y;
                            let e1 = p1 - p0;
                            let e2 = p2 - p1;
                            if e1.length_squared() <= 1.0e-12 {
                                return Err(GCOL_STATUS_DEGENERATE);
                            }
                            let cross = e1.x * e2.y - e1.y * e2.x;
                            if cross < -1.0e-4 {
                                return Err(GCOL_STATUS_DEGENERATE);
                            }
                        }
                        if area2 <= 1.0e-8 {
                            return Err(GCOL_STATUS_DEGENERATE);
                        }
                        let sh = SharedShape::convex_polyline_unmodified(verts)
                            .ok_or(GCOL_STATUS_DEGENERATE)?;
                        heap_est_bytes += vc * 32;
                        sh
                    };

                    let center = [
                        0.5 * (gs.aabb_min[0] + gs.aabb_max[0]),
                        0.5 * (gs.aabb_min[1] + gs.aabb_max[1]),
                        0.0,
                    ];
                    let half = [
                        0.5 * (gs.aabb_max[0] - gs.aabb_min[0]),
                        0.5 * (gs.aabb_max[1] - gs.aabb_min[1]),
                        0.0,
                    ];
                    (LeafGeom::Shape(shape), center, half)
                }

                _ => return Err(GCOL_STATUS_DIM_MISMATCH),
            };

            #[cfg(feature = "dim3")]
            aabbs.push(Aabb::new(
                Vector::new(gs.aabb_min[0], gs.aabb_min[1], gs.aabb_min[2]),
                Vector::new(gs.aabb_max[0], gs.aabb_max[1], gs.aabb_max[2]),
            ));

            #[cfg(all(feature = "dim2", not(feature = "dim3")))]
            {
                if is_dim2_scene {
                    aabbs.push(Aabb::new(
                        Vector::new(gs.aabb_min[0], gs.aabb_min[1]),
                        Vector::new(gs.aabb_max[0], gs.aabb_max[1]),
                    ));
                } else {
                    aabbs.push(Aabb::new(
                        Vector::new(gs.aabb_min[0], gs.aabb_min[2]),
                        Vector::new(gs.aabb_max[0], gs.aabb_max[2]),
                    ));
                }
            }

            let start_disabled = (gs.flags & GCOL_SHAPE_FLAG_START_DISABLED) != 0;
            if !start_disabled {
                initial_enabled[s_idx >> 6] |= 1u64 << (s_idx & 63);
                initial_gain_q8[s_idx] = 255;
            }

            shapes.push(StaticShape {
                name_hash: gs.name_hash,
                kind: gs.kind,
                material_id: gs.material_id,
                flags: gs.flags,
                group_id: gs.group_id,
                thickness_override_mm: gs.thickness_override_mm,
                aabb_min: gs.aabb_min,
                aabb_max: gs.aabb_max,
                box_center,
                box_half_extents,
                geom,
            });
        }

        let bvh = Bvh::from_leaves(BvhBuildStrategy::Ploc, &aabbs);
        let hash_lo = (hdr.payload_hash & 0xFFFF_FFFF) as u32;
        let hash_hi = (hdr.payload_hash >> 32) as u32;

        let info = SceneInfo {
            status: GCOL_STATUS_OK,
            shape_count: shape_count as u32,
            tri_count: total_tris as u32,
            hull_count,
            box_count,
            heap_est_bytes: heap_est_bytes as u32,
            hash_lo,
            hash_hi,
            epoch: 0,
        };

        let data = Arc::new(StaticSceneData {
            shapes,
            materials,
            material_count: matl_count,
            bvh,
            ground_plane,
            is_dim2_scene,
            info,
            has_non_box_thickness,
            initial_enabled,
            initial_gain_q8,
        });

        Ok(Self {
            enabled: data.initial_enabled,
            gain_q8: data.initial_gain_q8,
            data,
            epoch: 0,
            dirty_aabb: None,
        })
    }

    /// Resets runtime group toggle bits & epoch back to initial committed scene state.
    #[inline]
    pub fn clone_reset(&self) -> Self {
        Self {
            enabled: self.data.initial_enabled,
            gain_q8: self.data.initial_gain_q8,
            data: Arc::clone(&self.data),
            epoch: 0,
            dirty_aabb: None,
        }
    }

    #[inline(always)]
    pub fn shapes(&self) -> &[StaticShape] {
        &self.data.shapes
    }

    #[inline(always)]
    pub fn shape_count(&self) -> usize {
        self.data.shapes.len()
    }

    #[inline(always)]
    pub fn material(&self, material_id: u8) -> &StaticMaterial {
        &self.data.materials[(material_id as usize).min(GCOL_MAX_MATERIALS - 1)]
    }

    #[inline(always)]
    pub fn ground_plane(&self) -> GroundPlane {
        self.data.ground_plane
    }

    #[inline(always)]
    pub fn ground_axes(&self) -> [usize; 2] {
        self.data.ground_plane.axes()
    }

    #[inline(always)]
    pub fn is_dim2_scene(&self) -> bool {
        self.data.is_dim2_scene
    }

    #[inline(always)]
    pub fn info(&self) -> SceneInfo {
        let mut info = self.data.info;
        info.epoch = self.epoch;
        info
    }

    #[inline(always)]
    pub fn has_non_box_thickness_materials(&self) -> bool {
        self.data.has_non_box_thickness
    }

    #[inline(always)]
    pub fn epoch(&self) -> u32 {
        self.epoch
    }

    #[inline]
    pub fn take_dirty_aabb(&mut self) -> Option<[f32; 6]> {
        self.dirty_aabb.take()
    }

    #[inline(always)]
    pub fn is_shape_enabled(&self, shape_idx: usize) -> bool {
        if shape_idx >= self.data.shapes.len() {
            return false;
        }
        (self.enabled[shape_idx >> 6] & (1u64 << (shape_idx & 63))) != 0
    }

    #[inline(always)]
    pub fn shape_gain_q8(&self, shape_idx: usize) -> u8 {
        if shape_idx >= GCOL_MAX_SHAPES {
            return 0;
        }
        self.gain_q8[shape_idx]
    }

    // ========================================================================
    // Fast Generic Static Raycasts (AI line-of-sight, hitscan, cover probes)
    // ========================================================================
    //
    // Unlike `cast_acoustic_ray_with_thickness`, these queries:
    // - filter on caller-provided `GCOL_SHAPE_FLAG_*` bits (`flags_mask`, typically `PHYS`) instead of
    //   the acoustic flag / `gain_q8`, honouring runtime group toggles (`is_shape_enabled`);
    // - skip sensors unless `flags_mask` explicitly contains `GCOL_SHAPE_FLAG_SENSOR`;
    // - skip every shape whose `group_id == exclude_group` (when `exclude_group != 0`);
    // - perform zero material / thickness math and zero heap allocations.
    //
    // Time of impact is expressed in units of `dir` (`hit = origin + dir * toi`), so callers should
    // pass a unit-length `dir_norm` to get meters. Rays starting inside a solid shape report `toi = 0`.

    /// Returns `true` iff shape `idx` participates in generic static ray queries.
    #[inline(always)]
    fn ray_filter_accepts(&self, idx: usize, flags_mask: u16, exclude_group: u16) -> bool {
        let Some(shape) = self.data.shapes.get(idx) else {
            return false;
        };
        if (shape.flags & flags_mask) == 0 {
            return false;
        }
        if (flags_mask & GCOL_SHAPE_FLAG_SENSOR) == 0 && (shape.flags & GCOL_SHAPE_FLAG_SENSOR) != 0
        {
            return false;
        }
        if exclude_group != 0 && shape.group_id == exclude_group {
            return false;
        }
        self.is_shape_enabled(idx)
    }

    /// Exact ray vs. leaf geometry test (`LeafGeom::{Aabb, Obb, Shape}`) returning the entry `toi`
    /// in `[0, max_toi]` (3D build).
    #[cfg(feature = "dim3")]
    #[inline]
    fn test_shape_ray(
        &self,
        idx: usize,
        origin: [f32; 3],
        dir: [f32; 3],
        max_toi: f32,
    ) -> Option<f32> {
        let shape = self.data.shapes.get(idx)?;
        match &shape.geom {
            LeafGeom::Aabb { min, max, .. } => {
                ray_intersect_aabb_3d(origin, dir, *min, *max, max_toi)
            }
            LeafGeom::Obb {
                center,
                half_extents,
                inv_rot,
                ..
            } => {
                let rel = glam::Vec3::new(
                    origin[0] - center[0],
                    origin[1] - center[1],
                    origin[2] - center[2],
                );
                let ls_orig = (*inv_rot * rel).to_array();
                let ls_dir = (*inv_rot * glam::Vec3::from_array(dir)).to_array();
                let min = [-half_extents[0], -half_extents[1], -half_extents[2]];
                let max = [half_extents[0], half_extents[1], half_extents[2]];
                ray_intersect_aabb_3d(ls_orig, ls_dir, min, max, max_toi)
            }
            LeafGeom::Shape(shared) => {
                let ray = Ray::new(
                    Vector::new(origin[0], origin[1], origin[2]),
                    Vector::new(dir[0], dir[1], dir[2]),
                );
                shared.cast_local_ray(&ray, max_toi, true)
            }
        }
    }

    /// Exact ray vs. leaf geometry test (2D build): legacy 3D-authored arenas test the conservative
    /// world AABB with a full 3D slab; authored `DIM2` scenes test the exact XY geometry (the `z`
    /// component of `dir` is ignored; a ray with zero XY motion degenerates to a containment test).
    #[cfg(all(feature = "dim2", not(feature = "dim3")))]
    #[inline]
    fn test_shape_ray(
        &self,
        idx: usize,
        origin: [f32; 3],
        dir: [f32; 3],
        max_toi: f32,
    ) -> Option<f32> {
        let shape = self.data.shapes.get(idx)?;
        if !self.data.is_dim2_scene {
            return ray_intersect_aabb_3d(origin, dir, shape.aabb_min, shape.aabb_max, max_toi);
        }
        match &shape.geom {
            LeafGeom::Aabb { min, max, .. } => ray_intersect_aabb_interval_2d(
                [origin[0], origin[1]],
                [dir[0], dir[1]],
                [min[0], min[1]],
                [max[0], max[1]],
                max_toi,
            )
            .map(|(t0, _)| t0),
            LeafGeom::Obb {
                center,
                half_extents,
                cos_a,
                sin_a,
                ..
            } => {
                let rx = origin[0] - center[0];
                let ry = origin[1] - center[1];
                let lx = rx * *cos_a + ry * *sin_a;
                let ly = -rx * *sin_a + ry * *cos_a;
                let ldx = dir[0] * *cos_a + dir[1] * *sin_a;
                let ldy = -dir[0] * *sin_a + dir[1] * *cos_a;
                ray_intersect_aabb_interval_2d(
                    [lx, ly],
                    [ldx, ldy],
                    [-half_extents[0], -half_extents[1]],
                    [half_extents[0], half_extents[1]],
                    max_toi,
                )
                .map(|(t0, _)| t0)
            }
            LeafGeom::Shape(shared) => {
                let pt = Vector::new(origin[0], origin[1]);
                if dir[0] * dir[0] + dir[1] * dir[1] <= 1.0e-12 {
                    return shared.contains_local_point(pt).then_some(0.0);
                }
                let ray = Ray::new(pt, Vector::new(dir[0], dir[1]));
                shared.cast_local_ray(&ray, max_toi, true)
            }
        }
    }

    /// Validates generic raycast inputs (finite origin/dir, non-degenerate dir, finite `max_dist > 0`).
    #[inline(always)]
    fn ray_inputs_valid(origin: [f32; 3], dir: [f32; 3], max_dist: f32) -> bool {
        let finite = origin.iter().chain(dir.iter()).all(|v| v.is_finite());
        let dir_len_sq = dir[0] * dir[0] + dir[1] * dir[1] + dir[2] * dir[2];
        finite && dir_len_sq > 1.0e-12 && max_dist.is_finite() && max_dist > 0.0
    }

    /// Leaf callback shared by closest / any-hit traversals. In any-hit mode every accepted hit is
    /// reported as `toi = 0`, which collapses the BVH best-first bound to `0` and prunes every
    /// remaining node (`aabb_cost < 0` is never true) for an O(first-hit) early-out.
    #[inline(always)]
    #[allow(clippy::too_many_arguments)]
    fn leaf_ray_hit(
        &self,
        leaf_id: u32,
        best: f32,
        origin: [f32; 3],
        dir: [f32; 3],
        flags_mask: u16,
        exclude_group: u16,
        any_hit: bool,
    ) -> Option<f32> {
        let idx = leaf_id as usize;
        if !self.ray_filter_accepts(idx, flags_mask, exclude_group) {
            return None;
        }
        let toi = self.test_shape_ray(idx, origin, dir, best)?;
        Some(if any_hit { 0.0 } else { toi })
    }

    /// Point-query fallback used when a 2D-build ray has no motion in the BVH plane: scans every
    /// leaf overlapping the projected origin and keeps the smallest exact `toi` (ties -> lower index).
    #[cfg(all(feature = "dim2", not(feature = "dim3")))]
    #[allow(clippy::too_many_arguments)]
    fn raycast_point_fallback(
        &self,
        pt: Vector,
        origin: [f32; 3],
        dir: [f32; 3],
        max_dist: f32,
        flags_mask: u16,
        exclude_group: u16,
        any_hit: bool,
    ) -> Option<(u32, f32)> {
        let query = Aabb::new(pt, pt);
        let mut best: Option<(u32, f32)> = None;
        for leaf_id in self.data.bvh.intersect_aabb(&query) {
            let idx = leaf_id as usize;
            if !self.ray_filter_accepts(idx, flags_mask, exclude_group) {
                continue;
            }
            let bound = best.map_or(max_dist, |(_, t)| t);
            if let Some(toi) = self.test_shape_ray(idx, origin, dir, bound) {
                if any_hit {
                    return Some((leaf_id, 0.0));
                }
                let better = match best {
                    None => true,
                    Some((bl, bt)) => toi < bt || (toi == bt && leaf_id < bl),
                };
                if better {
                    best = Some((leaf_id, toi));
                }
            }
        }
        best
    }

    #[inline]
    #[allow(clippy::too_many_arguments)]
    fn raycast_impl(
        &self,
        origin: [f32; 3],
        dir: [f32; 3],
        max_dist: f32,
        flags_mask: u16,
        exclude_group: u16,
        any_hit: bool,
    ) -> Option<(u32, f32)> {
        if flags_mask == 0
            || self.data.shapes.is_empty()
            || !Self::ray_inputs_valid(origin, dir, max_dist)
        {
            return None;
        }

        #[cfg(feature = "dim3")]
        {
            let ray = Ray::new(
                Vector::new(origin[0], origin[1], origin[2]),
                Vector::new(dir[0], dir[1], dir[2]),
            );
            self.data.bvh.cast_ray(&ray, max_dist, |leaf_id, best| {
                self.leaf_ray_hit(
                    leaf_id,
                    best,
                    origin,
                    dir,
                    flags_mask,
                    exclude_group,
                    any_hit,
                )
            })
        }

        #[cfg(all(feature = "dim2", not(feature = "dim3")))]
        {
            // The 2D BVH is built over `(x, y)` for authored DIM2 scenes and `(x, z)` for legacy
            // 3D-authored arenas. Projecting the (unnormalized) direction keeps the exact same
            // `toi` parametrization as the 3D ray, so `max_dist` and leaf tois stay consistent.
            let [u, v] = if self.data.is_dim2_scene {
                [0usize, 1usize]
            } else {
                [0usize, 2usize]
            };
            let du = dir[u];
            let dv = dir[v];
            if du * du + dv * dv <= 1.0e-12 {
                return self.raycast_point_fallback(
                    Vector::new(origin[u], origin[v]),
                    origin,
                    dir,
                    max_dist,
                    flags_mask,
                    exclude_group,
                    any_hit,
                );
            }
            let ray = Ray::new(Vector::new(origin[u], origin[v]), Vector::new(du, dv));
            self.data.bvh.cast_ray(&ray, max_dist, |leaf_id, best| {
                self.leaf_ray_hit(
                    leaf_id,
                    best,
                    origin,
                    dir,
                    flags_mask,
                    exclude_group,
                    any_hit,
                )
            })
        }
    }

    /// Closest static hit along `origin + dir_norm * t`, `t in [0, max_dist)`, over enabled shapes
    /// matching `flags_mask` (excluding `exclude_group` when non-zero). Returns `(shape_index, toi)`.
    ///
    /// Returns `None` for non-finite inputs, a zero-length `dir_norm`, non-finite / non-positive
    /// `max_dist`, or `flags_mask == 0`.
    #[inline]
    pub fn raycast_closest(
        &self,
        origin: [f32; 3],
        dir_norm: [f32; 3],
        max_dist: f32,
        flags_mask: u16,
        exclude_group: u16,
    ) -> Option<(u32, f32)> {
        self.raycast_impl(origin, dir_norm, max_dist, flags_mask, exclude_group, false)
    }

    /// Fast boolean any-hit query with best-first BVH early-out on the first accepted hit.
    /// Always equals `self.raycast_closest(..).is_some()` for identical arguments.
    #[inline]
    pub fn raycast_any(
        &self,
        origin: [f32; 3],
        dir_norm: [f32; 3],
        max_dist: f32,
        flags_mask: u16,
        exclude_group: u16,
    ) -> bool {
        self.raycast_impl(origin, dir_norm, max_dist, flags_mask, exclude_group, true)
            .is_some()
    }

    /// Returns `true` iff the segment `a -> b` is blocked by an enabled static shape matching
    /// `flags_mask` (excluding `exclude_group` when non-zero).
    ///
    /// Guards: non-finite endpoints are conservatively reported as **blocked**; coincident /
    /// degenerate segments (`|b - a| <= 1e-4 m`) are reported as **not blocked**.
    #[inline]
    pub fn segment_blocked(
        &self,
        a: [f32; 3],
        b: [f32; 3],
        flags_mask: u16,
        exclude_group: u16,
    ) -> bool {
        if !a.iter().chain(b.iter()).all(|v| v.is_finite()) {
            return true;
        }
        let d = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
        let dist_sq = d[0] * d[0] + d[1] * d[1] + d[2] * d[2];
        if !dist_sq.is_finite() {
            return true;
        }
        if dist_sq <= 1.0e-8 {
            return false;
        }
        let dist = dist_sq.sqrt();
        let inv = 1.0 / dist;
        self.raycast_any(
            a,
            [d[0] * inv, d[1] * inv, d[2] * inv],
            dist,
            flags_mask,
            exclude_group,
        )
    }

    /// Physical line of sight between `a` and `b` (`!segment_blocked(a, b, PHYS, 0)`), honouring
    /// toggled door groups. Non-finite endpoints never have line of sight.
    #[inline]
    pub fn has_line_of_sight(&self, a: [f32; 3], b: [f32; 3]) -> bool {
        !self.segment_blocked(a, b, GCOL_SHAPE_FLAG_PHYS, 0)
    }

    /// Toggles physics `enabled` and acoustic `gain_q8` for all shapes in `group_id != 0`,
    /// bumping `epoch` and accumulating affected AABBs into `dirty_aabb`.
    /// Returns `true` if any shape's physics `enabled` state changed.
    pub fn set_group_state(&mut self, group_id: u16, enabled: bool, gain_q8: u8) -> bool {
        if group_id == 0 {
            return false;
        }
        let mut phys_changed = false;
        let mut any_matched = false;

        for (i, shape) in self.data.shapes.iter().enumerate() {
            if shape.group_id != group_id {
                continue;
            }
            any_matched = true;
            let prev_en = (self.enabled[i >> 6] & (1u64 << (i & 63))) != 0;
            if enabled {
                self.enabled[i >> 6] |= 1u64 << (i & 63);
            } else {
                self.enabled[i >> 6] &= !(1u64 << (i & 63));
            }
            self.gain_q8[i] = gain_q8;

            if prev_en != enabled {
                phys_changed = true;
                let [x0, y0, z0] = shape.aabb_min;
                let [x1, y1, z1] = shape.aabb_max;
                self.dirty_aabb = Some(match self.dirty_aabb {
                    None => [x0, y0, z0, x1, y1, z1],
                    Some(cur) => [
                        cur[0].min(x0),
                        cur[1].min(y0),
                        cur[2].min(z0),
                        cur[3].max(x1),
                        cur[4].max(y1),
                        cur[5].max(z1),
                    ],
                });
            }
        }

        if any_matched {
            self.epoch = self.epoch.wrapping_add(1);
        }
        phys_changed
    }

    /// Exports live `GCOL_SHAPE_BOX` shapes into `.bss` `StaticBoxColliderDesc` array
    /// (`<= STATIC_BOX_CAPACITY`), returning the live box descriptor count (`24` on default arena).
    pub fn write_box_descs(&self, out: &mut [StaticBoxColliderDesc; STATIC_BOX_CAPACITY]) -> usize {
        let mut count = 0usize;
        for shape in &self.data.shapes {
            if shape.kind != GCOL_SHAPE_BOX {
                continue;
            }
            if count >= STATIC_BOX_CAPACITY {
                break;
            }
            let mat = self.material(shape.material_id);
            let mat_tag = if (shape.flags & GCOL_SHAPE_FLAG_TOGGLEABLE) != 0 || shape.group_id != 0
            {
                STATIC_MAT_DOOR
            } else if mat.is_enclosure_wall {
                STATIC_MAT_OCCLUSION_WALL
            } else if mat.surface_class == 0
                && shape.aabb_max[1] <= 0.05
                && (shape.aabb_max[0] - shape.aabb_min[0]) >= 40.0
            {
                STATIC_MAT_FLOOR
            } else if mat.surface_class <= 1 {
                STATIC_MAT_PILLAR
            } else {
                STATIC_MAT_COVER
            };

            let (center, half_extents) = match &shape.geom {
                LeafGeom::Aabb { .. } => (shape.box_center, shape.box_half_extents),
                _ => (
                    [
                        0.5 * (shape.aabb_min[0] + shape.aabb_max[0]),
                        0.5 * (shape.aabb_min[1] + shape.aabb_max[1]),
                        0.5 * (shape.aabb_min[2] + shape.aabb_max[2]),
                    ],
                    [
                        0.5 * (shape.aabb_max[0] - shape.aabb_min[0]),
                        0.5 * (shape.aabb_max[1] - shape.aabb_min[1]),
                        0.5 * (shape.aabb_max[2] - shape.aabb_min[2]),
                    ],
                ),
            };

            out[count] = StaticBoxColliderDesc {
                center,
                half_extents,
                meta: [mat_tag, mat.absorption],
            };
            count += 1;
        }
        for slot in out.iter_mut().skip(count) {
            *slot = StaticBoxColliderDesc::zeroed();
        }
        count
    }

    /// Casts an acoustic occlusion ray against the 2-level BVH, returning `(Option<AcousticRayHit>, rays_cast)`.
    /// When `measure_thickness` is `true` and the hit material has `tau_mm != 0` with no override:
    /// - `Box` (`Aabb`/`Obb`): `tmax - tmin` (`0` extra casts)
    /// - `Hull`: `+1` reversed cast
    /// - `TriMesh`: `<= 2` crossings (`<= 3` extra casts)
    #[inline]
    pub fn cast_acoustic_ray_with_thickness(
        &self,
        origin: [f32; 3],
        dir_norm: [f32; 3],
        max_dist: f32,
        measure_thickness: bool,
    ) -> (Option<AcousticRayHit>, u32) {
        if !max_dist.is_finite() || max_dist <= 1.0e-4 {
            return (None, 0);
        }

        #[cfg(feature = "dim3")]
        {
            let ray = Ray::new(
                Vector::new(origin[0], origin[1], origin[2]),
                Vector::new(dir_norm[0], dir_norm[1], dir_norm[2]),
            );

            let hit_pair = self.data.bvh.cast_ray(&ray, max_dist, |leaf_id, best| {
                let idx = leaf_id as usize;
                if idx >= self.data.shapes.len() {
                    return None;
                }
                let shape = &self.data.shapes[idx];
                if (shape.flags & GCOL_SHAPE_FLAG_ACOUSTIC) == 0 || self.gain_q8[idx] == 0 {
                    return None;
                }
                match &shape.geom {
                    LeafGeom::Aabb { min, max, .. } => {
                        ray_intersect_aabb_3d(origin, dir_norm, *min, *max, best)
                    }
                    LeafGeom::Obb {
                        center,
                        half_extents,
                        inv_rot,
                        ..
                    } => {
                        let rel = glam::Vec3::new(
                            origin[0] - center[0],
                            origin[1] - center[1],
                            origin[2] - center[2],
                        );
                        let ls_orig = (*inv_rot * rel).to_array();
                        let ls_dir = (*inv_rot * glam::Vec3::from_array(dir_norm)).to_array();
                        let min = [-half_extents[0], -half_extents[1], -half_extents[2]];
                        let max = [half_extents[0], half_extents[1], half_extents[2]];
                        ray_intersect_aabb_3d(ls_orig, ls_dir, min, max, best)
                    }
                    LeafGeom::Shape(shared) => shared.cast_local_ray(&ray, best, true),
                }
            });

            let mut casts = 1u32;
            let Some((leaf_idx, toi)) = hit_pair else {
                return (None, casts);
            };

            let shape = &self.data.shapes[leaf_idx as usize];
            let mat = self.material(shape.material_id);
            let gain_scale = if self.gain_q8[leaf_idx as usize] == 255 {
                1.0
            } else {
                (self.gain_q8[leaf_idx as usize] as f32) * (1.0 / 255.0)
            };

            let tau_m = (mat.tau_mm as f32) * 0.001;
            let thickness_m = if shape.thickness_override_mm != 0 {
                (shape.thickness_override_mm as f32) * 0.001
            } else if !measure_thickness || mat.tau_mm == 0 {
                0.0
            } else {
                match &shape.geom {
                    LeafGeom::Aabb { min, max, .. } => {
                        ray_intersect_aabb_interval_3d(origin, dir_norm, *min, *max, max_dist)
                            .map(|(t0, t1)| (t1 - t0).max(0.0))
                            .unwrap_or(0.0)
                    }
                    LeafGeom::Obb {
                        center,
                        half_extents,
                        inv_rot,
                        ..
                    } => {
                        let rel = glam::Vec3::new(
                            origin[0] - center[0],
                            origin[1] - center[1],
                            origin[2] - center[2],
                        );
                        let ls_orig = (*inv_rot * rel).to_array();
                        let ls_dir = (*inv_rot * glam::Vec3::from_array(dir_norm)).to_array();
                        let min = [-half_extents[0], -half_extents[1], -half_extents[2]];
                        let max = [half_extents[0], half_extents[1], half_extents[2]];
                        ray_intersect_aabb_interval_3d(ls_orig, ls_dir, min, max, max_dist)
                            .map(|(t0, t1)| (t1 - t0).max(0.0))
                            .unwrap_or(0.0)
                    }
                    LeafGeom::Shape(shared) => {
                        if shared.as_convex_polyhedron().is_some() {
                            casts += 1;
                            let end_pt = ray.point_at(max_dist);
                            let rev_ray = Ray::new(end_pt, -ray.dir);
                            let max_rev = (max_dist - toi).max(0.0);
                            if let Some(toi_rev) = shared.cast_local_ray(&rev_ray, max_rev, true) {
                                let t_exit = max_dist - toi_rev;
                                (t_exit - toi).max(0.0)
                            } else {
                                0.0
                            }
                        } else if let Some(tm) = shared.as_trimesh() {
                            let mut total_t = 0.0f32;
                            // Crossing 1: probe backfaces starting slightly before `toi` so
                            // both outside->in->out AND inside->out rays resolve in 1 extra cast!
                            let t_probe = (toi - 1.0e-5).max(0.0);
                            let rem1 = (max_dist - t_probe).max(0.0);
                            casts += 1;
                            let mut next_start = None;
                            if let Some(back1) = tm.cast_local_ray_with_culling(
                                &Ray::new(ray.point_at(t_probe), ray.dir),
                                rem1,
                                RayCullingMode::IgnoreFrontfaces,
                            ) {
                                let exit1 = t_probe + back1.time_of_impact;
                                if back1.time_of_impact <= 2.0e-5 {
                                    // Ray started inside mesh: `toi` itself was exit1.
                                    total_t += toi;
                                    next_start = Some(toi + 1.0e-5);
                                } else {
                                    total_t += (exit1 - toi).max(0.0);
                                    next_start = Some(exit1 + 1.0e-5);
                                }
                            }
                            // Optional Crossing 2 (at most +2 extra casts => <= 3 total extra)
                            if let Some(t2) = next_start {
                                if t2 < max_dist {
                                    casts += 1;
                                    if let Some(front2) = tm.cast_local_ray_with_culling(
                                        &Ray::new(ray.point_at(t2), ray.dir),
                                        max_dist - t2,
                                        RayCullingMode::IgnoreBackfaces,
                                    ) {
                                        let enter2 = t2 + front2.time_of_impact;
                                        if enter2 < max_dist {
                                            casts += 1;
                                            if let Some(back2) = tm.cast_local_ray_with_culling(
                                                &Ray::new(ray.point_at(enter2), ray.dir),
                                                max_dist - enter2,
                                                RayCullingMode::IgnoreFrontfaces,
                                            ) {
                                                let exit2 = enter2 + back2.time_of_impact;
                                                total_t += (exit2 - enter2).max(0.0);
                                            }
                                        }
                                    }
                                }
                            }
                            total_t
                        } else {
                            0.0
                        }
                    }
                }
            };

            let eff_abs = if tau_m > 0.0 && thickness_m > 0.0 {
                let t2 = thickness_m * thickness_m;
                let tau2 = tau_m * tau_m;
                mat.absorption + (1.0 - mat.absorption) * (t2 / (t2 + tau2))
            } else {
                mat.absorption
            };

            (
                Some(AcousticRayHit {
                    leaf_id: leaf_idx,
                    toi,
                    absorption: eff_abs * gain_scale,
                    is_enclosure_wall: mat.is_enclosure_wall,
                    thickness_m,
                    tau_m,
                }),
                casts,
            )
        }

        #[cfg(all(feature = "dim2", not(feature = "dim3")))]
        {
            if !self.data.is_dim2_scene {
                // Legacy 2D arena: X/Z acoustic BVH over 3D AABBs
                let dxz_sq = dir_norm[0] * dir_norm[0] + dir_norm[2] * dir_norm[2];
                let mut casts = 1u32;
                let hit_pair = if dxz_sq > 1.0e-12 {
                    let ray_2d = Ray::new(
                        Vector::new(origin[0], origin[2]),
                        Vector::new(dir_norm[0], dir_norm[2]),
                    );
                    self.data.bvh.cast_ray(&ray_2d, max_dist, |leaf_id, best| {
                        let idx = leaf_id as usize;
                        if idx >= self.data.shapes.len() {
                            return None;
                        }
                        let shape = &self.data.shapes[idx];
                        if (shape.flags & GCOL_SHAPE_FLAG_ACOUSTIC) == 0 || self.gain_q8[idx] == 0 {
                            return None;
                        }
                        ray_intersect_aabb_3d(
                            origin,
                            dir_norm,
                            shape.aabb_min,
                            shape.aabb_max,
                            best,
                        )
                    })
                } else {
                    let pt = Vector::new(origin[0], origin[2]);
                    let query = Aabb::new(pt, pt);
                    let mut best_toi = max_dist;
                    let mut best_leaf = None;
                    for leaf_id in self.data.bvh.intersect_aabb(&query) {
                        let idx = leaf_id as usize;
                        if idx >= self.data.shapes.len() {
                            continue;
                        }
                        let shape = &self.data.shapes[idx];
                        if (shape.flags & GCOL_SHAPE_FLAG_ACOUSTIC) == 0 || self.gain_q8[idx] == 0 {
                            continue;
                        }
                        if let Some(toi) = ray_intersect_aabb_3d(
                            origin,
                            dir_norm,
                            shape.aabb_min,
                            shape.aabb_max,
                            best_toi,
                        ) {
                            best_toi = toi;
                            best_leaf = Some((leaf_id, toi));
                        }
                    }
                    best_leaf
                };

                let Some((leaf_idx, toi)) = hit_pair else {
                    return (None, casts);
                };
                let shape = &self.data.shapes[leaf_idx as usize];
                let mat = self.material(shape.material_id);
                let gain_scale = if self.gain_q8[leaf_idx as usize] == 255 {
                    1.0
                } else {
                    (self.gain_q8[leaf_idx as usize] as f32) * (1.0 / 255.0)
                };
                let tau_m = (mat.tau_mm as f32) * 0.001;
                let thickness_m = if shape.thickness_override_mm != 0 {
                    (shape.thickness_override_mm as f32) * 0.001
                } else if measure_thickness && mat.tau_mm != 0 {
                    ray_intersect_aabb_interval_3d(
                        origin,
                        dir_norm,
                        shape.aabb_min,
                        shape.aabb_max,
                        max_dist,
                    )
                    .map(|(t0, t1)| (t1 - t0).max(0.0))
                    .unwrap_or(0.0)
                } else {
                    0.0
                };
                let eff_abs = if tau_m > 0.0 && thickness_m > 0.0 {
                    let t2 = thickness_m * thickness_m;
                    let tau2 = tau_m * tau_m;
                    mat.absorption + (1.0 - mat.absorption) * (t2 / (t2 + tau2))
                } else {
                    mat.absorption
                };
                let _ = &mut casts;
                return (
                    Some(AcousticRayHit {
                        leaf_id: leaf_idx,
                        toi,
                        absorption: eff_abs * gain_scale,
                        is_enclosure_wall: mat.is_enclosure_wall,
                        thickness_m,
                        tau_m,
                    }),
                    casts,
                );
            }

            // Authored DIM2 scene: X/Y plane
            let dxy_sq = dir_norm[0] * dir_norm[0] + dir_norm[1] * dir_norm[1];
            if dxy_sq <= 1.0e-12 {
                return (None, 0);
            }
            let inv_l = 1.0 / dxy_sq.sqrt();
            let dx = dir_norm[0] * inv_l;
            let dy = dir_norm[1] * inv_l;
            let ray = Ray::new(Vector::new(origin[0], origin[1]), Vector::new(dx, dy));

            let mut casts = 1u32;
            let hit_pair = self.data.bvh.cast_ray(&ray, max_dist, |leaf_id, best| {
                let idx = leaf_id as usize;
                if idx >= self.data.shapes.len() {
                    return None;
                }
                let shape = &self.data.shapes[idx];
                if (shape.flags & GCOL_SHAPE_FLAG_ACOUSTIC) == 0 || self.gain_q8[idx] == 0 {
                    return None;
                }
                match &shape.geom {
                    LeafGeom::Aabb { min, max, .. } => ray_intersect_aabb_interval_2d(
                        [origin[0], origin[1]],
                        [dx, dy],
                        [min[0], min[1]],
                        [max[0], max[1]],
                        best,
                    )
                    .map(|(t0, _)| t0),
                    LeafGeom::Obb {
                        center,
                        half_extents,
                        cos_a,
                        sin_a,
                        ..
                    } => {
                        let rx = origin[0] - center[0];
                        let ry = origin[1] - center[1];
                        let lx = rx * *cos_a + ry * *sin_a;
                        let ly = -rx * *sin_a + ry * *cos_a;
                        let ldx = dx * *cos_a + dy * *sin_a;
                        let ldy = -dx * *sin_a + dy * *cos_a;
                        ray_intersect_aabb_interval_2d(
                            [lx, ly],
                            [ldx, ldy],
                            [-half_extents[0], -half_extents[1]],
                            [half_extents[0], half_extents[1]],
                            best,
                        )
                        .map(|(t0, _)| t0)
                    }
                    LeafGeom::Shape(shared) => shared.cast_local_ray(&ray, best, true),
                }
            });

            let Some((leaf_idx, toi)) = hit_pair else {
                return (None, casts);
            };
            let shape = &self.data.shapes[leaf_idx as usize];
            let mat = self.material(shape.material_id);
            let gain_scale = if self.gain_q8[leaf_idx as usize] == 255 {
                1.0
            } else {
                (self.gain_q8[leaf_idx as usize] as f32) * (1.0 / 255.0)
            };
            let tau_m = (mat.tau_mm as f32) * 0.001;
            let thickness_m = if shape.thickness_override_mm != 0 {
                (shape.thickness_override_mm as f32) * 0.001
            } else if !measure_thickness || mat.tau_mm == 0 {
                0.0
            } else {
                match &shape.geom {
                    LeafGeom::Aabb { min, max, .. } => ray_intersect_aabb_interval_2d(
                        [origin[0], origin[1]],
                        [dx, dy],
                        [min[0], min[1]],
                        [max[0], max[1]],
                        max_dist,
                    )
                    .map(|(t0, t1)| (t1 - t0).max(0.0))
                    .unwrap_or(0.0),
                    LeafGeom::Obb {
                        center,
                        half_extents,
                        cos_a,
                        sin_a,
                        ..
                    } => {
                        let rx = origin[0] - center[0];
                        let ry = origin[1] - center[1];
                        let lx = rx * *cos_a + ry * *sin_a;
                        let ly = -rx * *sin_a + ry * *cos_a;
                        let ldx = dx * *cos_a + dy * *sin_a;
                        let ldy = -dx * *sin_a + dy * *cos_a;
                        ray_intersect_aabb_interval_2d(
                            [lx, ly],
                            [ldx, ldy],
                            [-half_extents[0], -half_extents[1]],
                            [half_extents[0], half_extents[1]],
                            max_dist,
                        )
                        .map(|(t0, t1)| (t1 - t0).max(0.0))
                        .unwrap_or(0.0)
                    }
                    LeafGeom::Shape(shared) => {
                        if shared.as_convex_polygon().is_some() {
                            casts += 1;
                            let end_pt = ray.point_at(max_dist);
                            let rev_ray = Ray::new(end_pt, -ray.dir);
                            let max_rev = (max_dist - toi).max(0.0);
                            if let Some(toi_rev) = shared.cast_local_ray(&rev_ray, max_rev, true) {
                                (max_dist - toi_rev - toi).max(0.0)
                            } else {
                                0.0
                            }
                        } else if shared.as_polyline().is_some() {
                            // Up to 2 crossings (<= 3 extra casts) along the polyline segments
                            let mut total_t = 0.0f32;
                            let t_exit_start = toi + 1.0e-4;
                            if t_exit_start < max_dist {
                                casts += 1;
                                if let Some(exit1) = shared.cast_local_ray(
                                    &Ray::new(ray.point_at(t_exit_start), ray.dir),
                                    max_dist - t_exit_start,
                                    true,
                                ) {
                                    let t_exit1 = t_exit_start + exit1;
                                    total_t += (t_exit1 - toi).max(0.0);
                                    let t2 = t_exit1 + 1.0e-4;
                                    if t2 < max_dist {
                                        casts += 1;
                                        if let Some(enter2) = shared.cast_local_ray(
                                            &Ray::new(ray.point_at(t2), ray.dir),
                                            max_dist - t2,
                                            true,
                                        ) {
                                            let t_enter2 = t2 + enter2;
                                            let t3 = t_enter2 + 1.0e-4;
                                            if t3 < max_dist {
                                                casts += 1;
                                                if let Some(exit2) = shared.cast_local_ray(
                                                    &Ray::new(ray.point_at(t3), ray.dir),
                                                    max_dist - t3,
                                                    true,
                                                ) {
                                                    let t_exit2 = t3 + exit2;
                                                    total_t += (t_exit2 - t_enter2).max(0.0);
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                            total_t
                        } else {
                            0.0
                        }
                    }
                }
            };

            let eff_abs = if tau_m > 0.0 && thickness_m > 0.0 {
                let t2 = thickness_m * thickness_m;
                let tau2 = tau_m * tau_m;
                mat.absorption + (1.0 - mat.absorption) * (t2 / (t2 + tau2))
            } else {
                mat.absorption
            };

            (
                Some(AcousticRayHit {
                    leaf_id: leaf_idx,
                    toi,
                    absorption: eff_abs * gain_scale,
                    is_enclosure_wall: mat.is_enclosure_wall,
                    thickness_m,
                    tau_m,
                }),
                casts,
            )
        }
    }

    /// Shared conservative solid-grid rasterizer consumed by navigation and Tier-B bullets.
    ///
    /// Writes `NAV_WALL (255)` for every cell whose column overlaps an enabled static shape
    /// matching `flags_mask` (and not matching `exclude_group`, when `exclude_group != 0`)
    /// within `[y_lo, y_hi]` expanded by `inflate_m`, and `0` for clear cells.
    #[allow(clippy::too_many_arguments)]
    pub fn rasterize_solid_grid(
        &self,
        origin: [f32; 2],
        cell_m: f32,
        w: u16,
        h: u16,
        y_lo: f32,
        y_hi: f32,
        inflate_m: f32,
        flags_mask: u16,
        exclude_group: u16,
        out: &mut [u8],
    ) {
        let wu = w as usize;
        let hu = h as usize;
        if wu == 0 || hu == 0 || out.len() < wu.saturating_mul(hu) {
            return;
        }
        self.rasterize_solid_grid_region(
            origin,
            cell_m,
            w,
            h,
            y_lo,
            y_hi,
            inflate_m,
            flags_mask,
            exclude_group,
            0..wu,
            0..hu,
            out,
        );
    }

    /// Incremental sub-rectangle rasterizer used by both [`Self::rasterize_solid_grid`] and
    /// `take_dirty_aabb()` door-toggle updates.
    #[allow(clippy::too_many_arguments)]
    pub fn rasterize_solid_grid_region(
        &self,
        origin: [f32; 2],
        cell_m: f32,
        w: u16,
        h: u16,
        y_lo: f32,
        y_hi: f32,
        inflate_m: f32,
        flags_mask: u16,
        exclude_group: u16,
        x_range: core::ops::Range<usize>,
        z_range: core::ops::Range<usize>,
        out: &mut [u8],
    ) {
        let wu = w as usize;
        let hu = h as usize;
        if wu == 0
            || hu == 0
            || out.len() < wu.saturating_mul(hu)
            || !cell_m.is_finite()
            || cell_m <= 0.0
            || !origin[0].is_finite()
            || !origin[1].is_finite()
        {
            return;
        }

        let rx0 = x_range.start.min(wu);
        let rx1 = x_range.end.min(wu);
        let rz0 = z_range.start.min(hu);
        let rz1 = z_range.end.min(hu);
        if rx0 >= rx1 || rz0 >= rz1 {
            return;
        }

        for iz in rz0..rz1 {
            out[iz * wu + rx0..iz * wu + rx1].fill(0);
        }

        let inv_cell = 1.0 / cell_m;
        let r = inflate_m.max(0.0);
        let axes = self.ground_axes();
        let ax_u = axes[0];
        let ax_v = axes[1];
        let use_height_band = !self.data.is_dim2_scene && y_lo <= y_hi;
        let skip_sensors = (flags_mask & GCOL_SHAPE_FLAG_SENSOR) == 0;

        for (s_idx, shape) in self.data.shapes.iter().enumerate() {
            if !self.is_shape_enabled(s_idx) {
                continue;
            }
            if (shape.flags & flags_mask) == 0 {
                continue;
            }
            if skip_sensors && (shape.flags & GCOL_SHAPE_FLAG_SENSOR) != 0 {
                continue;
            }
            if exclude_group != 0 && shape.group_id == exclude_group {
                continue;
            }
            if use_height_band && (shape.aabb_max[1] < y_lo || shape.aabb_min[1] > y_hi) {
                continue;
            }

            let u_min = shape.aabb_min[ax_u] - r;
            let u_max = shape.aabb_max[ax_u] + r;
            let v_min = shape.aabb_min[ax_v] - r;
            let v_max = shape.aabb_max[ax_v] + r;

            let cx0 = (((u_min - origin[0]) * inv_cell).floor() as isize)
                .clamp(rx0 as isize, rx1 as isize) as usize;
            let cx1 = (((u_max - origin[0]) * inv_cell).ceil() as isize)
                .clamp(rx0 as isize, rx1 as isize) as usize;
            let cz0 = (((v_min - origin[1]) * inv_cell).floor() as isize)
                .clamp(rz0 as isize, rz1 as isize) as usize;
            let cz1 = (((v_max - origin[1]) * inv_cell).ceil() as isize)
                .clamp(rz0 as isize, rz1 as isize) as usize;
            if cx0 >= cx1 || cz0 >= cz1 {
                continue;
            }

            match &shape.geom {
                LeafGeom::Aabb { .. } => {
                    let c_u = shape.box_center[ax_u];
                    let c_v = shape.box_center[ax_v];
                    let h_u = shape.box_half_extents[ax_u] + r;
                    let h_v = shape.box_half_extents[ax_v] + r;
                    for iz in cz0..cz1 {
                        let wv = origin[1] + ((iz as f32) + 0.5) * cell_m;
                        if (wv - c_v).abs() > h_v {
                            continue;
                        }
                        for ix in cx0..cx1 {
                            let wu_pos = origin[0] + ((ix as f32) + 0.5) * cell_m;
                            if (wu_pos - c_u).abs() <= h_u {
                                out[iz * wu + ix] = NAV_WALL;
                            }
                        }
                    }
                }

                #[cfg(feature = "dim3")]
                LeafGeom::Obb {
                    center,
                    half_extents,
                    inv_rot,
                    ..
                } => {
                    let ay = *inv_rot * glam::Vec3::Y;
                    let limits = [
                        half_extents[0] + r,
                        half_extents[1] + r,
                        half_extents[2] + r,
                    ];
                    for iz in cz0..cz1 {
                        let wz = origin[1] + ((iz as f32) + 0.5) * cell_m;
                        for ix in cx0..cx1 {
                            let wx = origin[0] + ((ix as f32) + 0.5) * cell_m;
                            let d0 = *inv_rot
                                * glam::Vec3::new(wx - center[0], -center[1], wz - center[2]);
                            if obb_vertical_band_overlaps(
                                d0.to_array(),
                                ay.to_array(),
                                limits,
                                y_lo,
                                y_hi,
                            ) {
                                out[iz * wu + ix] = NAV_WALL;
                            }
                        }
                    }
                }

                #[cfg(all(feature = "dim2", not(feature = "dim3")))]
                LeafGeom::Obb {
                    center,
                    half_extents,
                    cos_a,
                    sin_a,
                    ..
                } => {
                    let hu_lim = half_extents[ax_u] + r;
                    let hv_lim = half_extents[ax_v] + r;
                    if self.data.is_dim2_scene {
                        for iz in cz0..cz1 {
                            let wy = origin[1] + ((iz as f32) + 0.5) * cell_m;
                            let dy = wy - center[1];
                            for ix in cx0..cx1 {
                                let wx = origin[0] + ((ix as f32) + 0.5) * cell_m;
                                let dx = wx - center[0];
                                let lx = dx * *cos_a + dy * *sin_a;
                                let ly = -dx * *sin_a + dy * *cos_a;
                                if lx.abs() <= hu_lim && ly.abs() <= hv_lim {
                                    out[iz * wu + ix] = NAV_WALL;
                                }
                            }
                        }
                    } else {
                        for iz in cz0..cz1 {
                            let wz = origin[1] + ((iz as f32) + 0.5) * cell_m;
                            if (wz - center[2]).abs() > hv_lim {
                                continue;
                            }
                            for ix in cx0..cx1 {
                                let wx = origin[0] + ((ix as f32) + 0.5) * cell_m;
                                if (wx - center[0]).abs() <= hu_lim {
                                    out[iz * wu + ix] = NAV_WALL;
                                }
                            }
                        }
                    }
                }

                #[cfg(feature = "dim3")]
                LeafGeom::Shape(shared) => {
                    if let Some(tm) = shared.as_trimesh() {
                        let verts = tm.vertices();
                        for tri in tm.indices() {
                            let p0 = verts[tri[0] as usize];
                            let p1 = verts[tri[1] as usize];
                            let p2 = verts[tri[2] as usize];
                            let ty_min = p0.y.min(p1.y).min(p2.y);
                            let ty_max = p0.y.max(p1.y).max(p2.y);
                            if use_height_band && (ty_max < y_lo || ty_min > y_hi) {
                                continue;
                            }
                            let tx_min = p0.x.min(p1.x).min(p2.x) - r;
                            let tx_max = p0.x.max(p1.x).max(p2.x) + r;
                            let tz_min = p0.z.min(p1.z).min(p2.z) - r;
                            let tz_max = p0.z.max(p1.z).max(p2.z) + r;

                            let sx0 = (((tx_min - origin[0]) * inv_cell).floor() as isize)
                                .clamp(cx0 as isize, cx1 as isize)
                                as usize;
                            let sx1 = (((tx_max - origin[0]) * inv_cell).ceil() as isize)
                                .clamp(cx0 as isize, cx1 as isize)
                                as usize;
                            let sz0 = (((tz_min - origin[1]) * inv_cell).floor() as isize)
                                .clamp(cz0 as isize, cz1 as isize)
                                as usize;
                            let sz1 = (((tz_max - origin[1]) * inv_cell).ceil() as isize)
                                .clamp(cz0 as isize, cz1 as isize)
                                as usize;
                            if sx0 >= sx1 || sz0 >= sz1 {
                                continue;
                            }
                            let a = [p0.x, p0.z];
                            let b = [p1.x, p1.z];
                            let c = [p2.x, p2.z];
                            let r2 = r * r;
                            for iz in sz0..sz1 {
                                let wz = origin[1] + ((iz as f32) + 0.5) * cell_m;
                                for ix in sx0..sx1 {
                                    let wx = origin[0] + ((ix as f32) + 0.5) * cell_m;
                                    if point_to_tri_2d_dist_sq([wx, wz], a, b, c) <= r2 {
                                        out[iz * wu + ix] = NAV_WALL;
                                    }
                                }
                            }
                        }
                    } else if let Some(hull) = shared.as_convex_polyhedron() {
                        let y_clamp_lo = y_lo.clamp(shape.aabb_min[1], shape.aabb_max[1]);
                        let y_clamp_hi = y_hi.clamp(shape.aabb_min[1], shape.aabb_max[1]);
                        let y_clamp_mid = 0.5 * (y_clamp_lo + y_clamp_hi);
                        for iz in cz0..cz1 {
                            let wz = origin[1] + ((iz as f32) + 0.5) * cell_m;
                            for ix in cx0..cx1 {
                                let wx = origin[0] + ((ix as f32) + 0.5) * cell_m;
                                let d = hull
                                    .distance_to_local_point(Vector::new(wx, y_clamp_mid, wz), true)
                                    .min(hull.distance_to_local_point(
                                        Vector::new(wx, y_clamp_lo, wz),
                                        true,
                                    ))
                                    .min(hull.distance_to_local_point(
                                        Vector::new(wx, y_clamp_hi, wz),
                                        true,
                                    ));
                                if d <= r {
                                    out[iz * wu + ix] = NAV_WALL;
                                }
                            }
                        }
                    }
                }

                #[cfg(all(feature = "dim2", not(feature = "dim3")))]
                LeafGeom::Shape(shared) => {
                    if let Some(poly) = shared.as_polyline() {
                        let verts = poly.vertices();
                        let r2 = r * r;
                        for seg in poly.indices() {
                            let a = verts[seg[0] as usize];
                            let b = verts[seg[1] as usize];
                            let sx_min = a.x.min(b.x) - r;
                            let sx_max = a.x.max(b.x) + r;
                            let sy_min = a.y.min(b.y) - r;
                            let sy_max = a.y.max(b.y) + r;
                            let sx0 = (((sx_min - origin[0]) * inv_cell).floor() as isize)
                                .clamp(cx0 as isize, cx1 as isize)
                                as usize;
                            let sx1 = (((sx_max - origin[0]) * inv_cell).ceil() as isize)
                                .clamp(cx0 as isize, cx1 as isize)
                                as usize;
                            let sy0 = (((sy_min - origin[1]) * inv_cell).floor() as isize)
                                .clamp(cz0 as isize, cz1 as isize)
                                as usize;
                            let sy1 = (((sy_max - origin[1]) * inv_cell).ceil() as isize)
                                .clamp(cz0 as isize, cz1 as isize)
                                as usize;
                            for iz in sy0..sy1 {
                                let wy = origin[1] + ((iz as f32) + 0.5) * cell_m;
                                for ix in sx0..sx1 {
                                    let wx = origin[0] + ((ix as f32) + 0.5) * cell_m;
                                    if point_to_seg_2d_dist_sq([wx, wy], [a.x, a.y], [b.x, b.y])
                                        <= r2
                                    {
                                        out[iz * wu + ix] = NAV_WALL;
                                    }
                                }
                            }
                        }
                    } else if let Some(cpoly) = shared.as_convex_polygon() {
                        for iz in cz0..cz1 {
                            let wy = origin[1] + ((iz as f32) + 0.5) * cell_m;
                            for ix in cx0..cx1 {
                                let wx = origin[0] + ((ix as f32) + 0.5) * cell_m;
                                if cpoly.distance_to_local_point(Vector::new(wx, wy), true) <= r {
                                    out[iz * wu + ix] = NAV_WALL;
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}

/// Exact 1D interval overlap test: does there exist `y in [y_lo, y_hi]` such that
/// `|d0[k] + y * ay[k]| <= limits[k]` for all `k in 0..3`?
#[cfg(feature = "dim3")]
#[inline(always)]
fn obb_vertical_band_overlaps(
    d0: [f32; 3],
    ay: [f32; 3],
    limits: [f32; 3],
    y_lo: f32,
    y_hi: f32,
) -> bool {
    let mut lo = y_lo;
    let mut hi = y_hi;
    for k in 0..3 {
        let a = ay[k];
        let lim = limits[k];
        if a.abs() < 1.0e-7 {
            if d0[k].abs() > lim {
                return false;
            }
        } else {
            let inv_a = 1.0 / a;
            let mut t1 = (-lim - d0[k]) * inv_a;
            let mut t2 = (lim - d0[k]) * inv_a;
            if t1 > t2 {
                core::mem::swap(&mut t1, &mut t2);
            }
            lo = lo.max(t1);
            hi = hi.min(t2);
            if lo > hi {
                return false;
            }
        }
    }
    true
}

#[inline(always)]
fn point_to_seg_2d_dist_sq(p: [f32; 2], a: [f32; 2], b: [f32; 2]) -> f32 {
    let abx = b[0] - a[0];
    let aby = b[1] - a[1];
    let apx = p[0] - a[0];
    let apy = p[1] - a[1];
    let ab_len_sq = abx * abx + aby * aby;
    if ab_len_sq <= 1.0e-12 {
        return apx * apx + apy * apy;
    }
    let t = ((apx * abx + apy * aby) / ab_len_sq).clamp(0.0, 1.0);
    let cx = a[0] + abx * t - p[0];
    let cy = a[1] + aby * t - p[1];
    cx * cx + cy * cy
}

/// Exact squared distance from 2D point `p` to triangle `(a, b, c)` (Ericson §5.1.5).
#[cfg(feature = "dim3")]
#[inline]
fn point_to_tri_2d_dist_sq(p: [f32; 2], a: [f32; 2], b: [f32; 2], c: [f32; 2]) -> f32 {
    // Check if inside triangle via signed edge half-spaces (works for both CW and CCW)
    let ab_cross = (b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0]);
    let bc_cross = (c[0] - b[0]) * (p[1] - b[1]) - (c[1] - b[1]) * (p[0] - b[0]);
    let ca_cross = (a[0] - c[0]) * (p[1] - c[1]) - (a[1] - c[1]) * (p[0] - c[0]);
    let has_neg = ab_cross < 0.0 || bc_cross < 0.0 || ca_cross < 0.0;
    let has_pos = ab_cross > 0.0 || bc_cross > 0.0 || ca_cross > 0.0;
    if !(has_neg && has_pos) {
        return 0.0;
    }
    point_to_seg_2d_dist_sq(p, a, b)
        .min(point_to_seg_2d_dist_sq(p, b, c))
        .min(point_to_seg_2d_dist_sq(p, c, a))
}
