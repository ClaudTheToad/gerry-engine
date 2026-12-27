//! GCOL v1 Static Collision Container & Runtime Scene Introspection ABI (`crates/gerry-abi`).
//!
//! Shared across offline `tools/asset-cooker` (`*.gcol`), TypeScript scene staging/validation,
//! and `gerry-sim`'s unified `StaticScene` (serving both Rapier colliders and acoustic BVH rays).

use bytemuck::{Pod, Zeroable};

/// Magic identifier `"GCOL"` little-endian (`0x4C4F_4347` = bytes `47 43 4F 4C`).
pub const GCOL_MAGIC: u32 = 0x4C4F_4347;
/// GCOL container format major version (`1`).
pub const GCOL_VERSION_MAJOR: u16 = 1;
/// GCOL container format minor version (`0`).
pub const GCOL_VERSION_MINOR: u16 = 0;
/// Canonical GCOL v1 header size in bytes (`64`).
pub const GCOL_HEADER_BYTES: usize = 64;

/// Maximum permitted GCOL blob payload size (`4 MiB`).
pub const GCOL_MAX_BLOB_BYTES: usize = 4 * 1024 * 1024;
/// Maximum section directory entries in a GCOL v1 blob.
pub const GCOL_MAX_SECTIONS: usize = 16;
/// Maximum static shapes in a committed GCOL scene.
pub const GCOL_MAX_SHAPES: usize = 1024;
/// Maximum total static triangles on desktop profile (`32,768`).
pub const GCOL_MAX_TRIS: usize = 32_768;
/// Maximum total static triangles on mobile profile (`16,384`).
pub const GCOL_MAX_TRIS_MOBILE: usize = 16_384;
/// Maximum vertices per convex hull shape (`64`).
pub const GCOL_MAX_HULL_VERTS: usize = 64;
/// Maximum collision/acoustic materials in `MATL` (`64`).
pub const GCOL_MAX_MATERIALS: usize = 64;
/// Maximum static box descriptors exposed in `.bss` (`1024 * 32 B = 32 KiB`).
pub const STATIC_BOX_CAPACITY: usize = 1024;
/// Sentinel `box_ref` when a `GcolShape` does not index into `BOXS`.
pub const GCOL_NO_BOX_REF: u32 = 0xFFFF_FFFF;

// Extended static architecture material tags stored in `StaticBoxColliderDesc::meta[0]`
// alongside `STATIC_MAT_FLOOR` (`0.0`), `STATIC_MAT_PILLAR` (`1.0`), `STATIC_MAT_OCCLUSION_WALL` (`2.0`).
pub const STATIC_MAT_DOOR: f32 = 3.0;
pub const STATIC_MAT_COVER: f32 = 4.0;
pub const STATIC_MAT_HALL: f32 = 5.0;

// GCOL section tags (little-endian ASCII `u32`).
pub const GCOL_TAG_MATL: u32 = 0x4C54_414D; // "MATL"
pub const GCOL_TAG_SHAP: u32 = 0x5041_4853; // "SHAP"
pub const GCOL_TAG_BOXS: u32 = 0x5358_4F42; // "BOXS"
pub const GCOL_TAG_VERT: u32 = 0x5452_4556; // "VERT"
pub const GCOL_TAG_INDX: u32 = 0x5844_4E49; // "INDX"
pub const GCOL_TAG_GRID: u32 = 0x4449_5247; // "GRID" (reserved)

// `GcolHeader::flags` bitmasks.
pub const GCOL_FLAG_DIM2: u32 = 1 << 0;
pub const GCOL_FLAG_QUANT_POS_RESERVED: u32 = 1 << 1;
pub const GCOL_FLAG_HAS_GRID_RESERVED: u32 = 1 << 2;
pub const GCOL_FLAG_DETERMINISTIC_COOK: u32 = 1 << 3;

// `GcolMaterial::mat_flags` bitmasks.
pub const GCOL_MAT_FLAG_ENCLOSURE_WALL: u8 = 1 << 0;

// `GcolShape::kind` discriminants.
pub const GCOL_SHAPE_BOX: u8 = 0;
pub const GCOL_SHAPE_TRIMESH: u8 = 1;
pub const GCOL_SHAPE_HULL: u8 = 2;
pub const GCOL_SHAPE_POLYLINE2D: u8 = 3;
pub const GCOL_SHAPE_CONVEX_POLY2D: u8 = 4;
pub const GCOL_SHAPE_CYLINDER_RESERVED: u8 = 5;
pub const GCOL_SHAPE_SPHERE_RESERVED: u8 = 6;
pub const GCOL_SHAPE_CAPSULE_RESERVED: u8 = 7;

// `GcolShape::flags` bitmasks.
pub const GCOL_SHAPE_FLAG_PHYS: u16 = 1 << 0;
pub const GCOL_SHAPE_FLAG_ACOUSTIC: u16 = 1 << 1;
pub const GCOL_SHAPE_FLAG_SENSOR: u16 = 1 << 2;
pub const GCOL_SHAPE_FLAG_TOGGLEABLE: u16 = 1 << 3;
pub const GCOL_SHAPE_FLAG_START_DISABLED: u16 = 1 << 4;
pub const GCOL_SHAPE_FLAG_THIN_SHELL: u16 = 1 << 5;
pub const GCOL_SHAPE_FLAG_CLOSED: u16 = 1 << 6;
pub const GCOL_SHAPE_FLAG_AXIS_ALIGNED: u16 = 1 << 7;
pub const GCOL_SHAPE_FLAG_SMOOTH: u16 = 1 << 8;
pub const GCOL_SHAPE_FLAG_ONE_WAY: u16 = 1 << 9;

// `sim_scene_commit` / `SceneInfo::status` validation status codes (`0..=11`).
pub const GCOL_STATUS_OK: u32 = 0;
pub const GCOL_STATUS_BAD_MAGIC: u32 = 1;
pub const GCOL_STATUS_BAD_VERSION: u32 = 2;
pub const GCOL_STATUS_SIZE_MISMATCH: u32 = 3;
pub const GCOL_STATUS_BAD_HASH: u32 = 4;
pub const GCOL_STATUS_BAD_SECTION: u32 = 5;
pub const GCOL_STATUS_LIMIT_EXCEEDED: u32 = 6;
pub const GCOL_STATUS_DIM_MISMATCH: u32 = 7;
pub const GCOL_STATUS_BAD_INDEX: u32 = 8;
pub const GCOL_STATUS_NON_FINITE: u32 = 9;
pub const GCOL_STATUS_DEGENERATE: u32 = 10;
pub const GCOL_STATUS_OOM: u32 = 11;

/// Exact 64-byte (`align(8)`) GCOL v1 binary container header.
///
/// `payload_hash` at offset `48..56` stores the FNV-1a-64 hash covering the **entire**
/// `[0, total_bytes)` blob (header + section directory + all sections) with bytes `@48..56` zeroed.
#[repr(C, align(8))]
#[derive(Clone, Copy, Debug, PartialEq, Pod, Zeroable)]
pub struct GcolHeader {
    /// Offset `0..4`: Must equal `GCOL_MAGIC` (`0x4C4F_4347`).
    pub magic: u32,
    /// Offset `4..6`: Container major version (`GCOL_VERSION_MAJOR = 1`).
    pub version_major: u16,
    /// Offset `6..8`: Container minor version (`GCOL_VERSION_MINOR = 0`).
    pub version_minor: u16,
    /// Offset `8..12`: `GCOL_FLAG_*` bitmask.
    pub flags: u32,
    /// Offset `12..14`: Section directory entry count (`<= 16`).
    pub section_count: u16,
    /// Offset `14..16`: Header size in bytes (`64`).
    pub header_bytes: u16,
    /// Offset `16..20`: Total blob size in bytes (`<= GCOL_MAX_BLOB_BYTES`).
    pub total_bytes: u32,
    /// Offset `20..24`: Shape count (`<= GCOL_MAX_SHAPES`).
    pub shape_count: u32,
    /// Offset `24..36`: World-space static scene AABB minimum `[min_x, min_y, min_z]`.
    pub world_aabb_min: [f32; 3],
    /// Offset `36..48`: World-space static scene AABB maximum `[max_x, max_y, max_z]`.
    pub world_aabb_max: [f32; 3],
    /// Offset `48..56`: FNV-1a-64 over `[0, total_bytes)` with `@48..56` zeroed.
    pub payload_hash: u64,
    /// Offset `56..60`: Diagnostic cooker tool/option hash.
    pub cook_info: u32,
    /// Offset `60..64`: Reserved padding (must be `0`).
    pub _reserved: u32,
}

const _: () = assert!(core::mem::size_of::<GcolHeader>() == 64);
const _: () = assert!(core::mem::align_of::<GcolHeader>() == 8);

impl GcolHeader {
    pub const SIZE: usize = 64;
    pub const ALIGN: usize = 8;

    #[inline]
    pub const fn zeroed() -> Self {
        Self {
            magic: 0,
            version_major: 0,
            version_minor: 0,
            flags: 0,
            section_count: 0,
            header_bytes: 0,
            total_bytes: 0,
            shape_count: 0,
            world_aabb_min: [0.0; 3],
            world_aabb_max: [0.0; 3],
            payload_hash: 0,
            cook_info: 0,
            _reserved: 0,
        }
    }
}

impl Default for GcolHeader {
    #[inline]
    fn default() -> Self {
        Self::zeroed()
    }
}

/// Computes the canonical FNV-1a-64 hash over a GCOL blob treating header bytes `48..56` as `0`.
#[inline]
pub fn gcol_compute_blob_hash(blob: &[u8]) -> u64 {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    let mut i = 0usize;
    while i < blob.len() {
        let byte = if (48..56).contains(&i) { 0 } else { blob[i] };
        hash ^= byte as u64;
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
        i += 1;
    }
    hash
}

/// 16-byte section directory entry at offset `64..` inside a GCOL v1 blob.
#[repr(C)]
#[derive(Clone, Copy, Debug, PartialEq, Eq, Pod, Zeroable)]
pub struct GcolSectionEntry {
    /// Offset `0..4`: Little-endian ASCII `GCOL_TAG_*` section tag.
    pub tag: u32,
    /// Offset `4..8`: 16-byte-aligned byte offset from start of blob.
    pub offset: u32,
    /// Offset `8..12`: Section payload size in bytes.
    pub size: u32,
    /// Offset `12..16`: Element count in this section.
    pub count: u32,
}

const _: () = assert!(core::mem::size_of::<GcolSectionEntry>() == 16);
const _: () = assert!(core::mem::align_of::<GcolSectionEntry>() == 4);

impl GcolSectionEntry {
    pub const SIZE: usize = 16;
    pub const ALIGN: usize = 4;

    #[inline]
    pub const fn zeroed() -> Self {
        Self {
            tag: 0,
            offset: 0,
            size: 0,
            count: 0,
        }
    }
}

impl Default for GcolSectionEntry {
    #[inline]
    fn default() -> Self {
        Self::zeroed()
    }
}

/// 16-byte collision + acoustic surface material entry inside `MATL`.
#[repr(C)]
#[derive(Clone, Copy, Debug, PartialEq, Eq, Pod, Zeroable)]
pub struct GcolMaterial {
    /// Offset `0..2`: Acoustic absorption `[0..65535] -> [0.0..1.0]`.
    pub absorption_u16: u16,
    /// Offset `2..4`: Half-transmission wall thickness length in millimeters (`0` = thickness model off).
    pub tau_mm: u16,
    /// Offset `4..5`: Rapier friction scaled by `100` (default `0.75` => `75`).
    pub friction_u8: u8,
    /// Offset `5..6`: Rapier restitution scaled by `255` (default `0.20` => `51`).
    pub restitution_u8: u8,
    /// Offset `6..7`: Surface audio SFX class (`0=generic, 1=concrete, 2=metal, ...`).
    pub surface_class: u8,
    /// Offset `7..8`: `GCOL_MAT_FLAG_*` bitmask.
    pub mat_flags: u8,
    /// Offset `8..12`: FNV-1a-32 hash of the material name.
    pub name_hash: u32,
    /// Offset `12..16`: Reserved padding (must be `0`).
    pub _reserved: u32,
}

const _: () = assert!(core::mem::size_of::<GcolMaterial>() == 16);
const _: () = assert!(core::mem::align_of::<GcolMaterial>() == 4);

impl GcolMaterial {
    pub const SIZE: usize = 16;
    pub const ALIGN: usize = 4;

    #[inline]
    pub const fn zeroed() -> Self {
        Self {
            absorption_u16: 0,
            tau_mm: 0,
            friction_u8: 0,
            restitution_u8: 0,
            surface_class: 0,
            mat_flags: 0,
            name_hash: 0,
            _reserved: 0,
        }
    }
}

impl Default for GcolMaterial {
    #[inline]
    fn default() -> Self {
        Self::zeroed()
    }
}

/// 64-byte static shape descriptor entry inside `SHAP`.
#[repr(C)]
#[derive(Clone, Copy, Debug, PartialEq, Pod, Zeroable)]
pub struct GcolShape {
    /// Offset `0..4`: FNV-1a-32 hash of the authored node name.
    pub name_hash: u32,
    /// Offset `4..5`: Shape geometry kind (`GCOL_SHAPE_*`).
    pub kind: u8,
    /// Offset `5..6`: Index into `MATL` (`< matl_count`).
    pub material_id: u8,
    /// Offset `6..8`: `GCOL_SHAPE_FLAG_*` bitmask.
    pub flags: u16,
    /// Offset `8..10`: Runtime toggle/door group ID (`0` = untoggled static).
    pub group_id: u16,
    /// Offset `10..12`: Explicit thickness override in millimeters (`0` = measure geometrically).
    pub thickness_override_mm: u16,
    /// Offset `12..16`: Reserved padding (must be `0`).
    pub _reserved0: u32,
    /// Offset `16..28`: World-space shape AABB minimum `[x, y, z]`.
    pub aabb_min: [f32; 3],
    /// Offset `28..40`: World-space shape AABB maximum `[x, y, z]`.
    pub aabb_max: [f32; 3],
    /// Offset `40..44`: First vertex index inside `VERT` (in vertex units).
    pub vert_first: u32,
    /// Offset `44..48`: Vertex count (`<= 65_535`; hull `<= 64`).
    pub vert_count: u32,
    /// Offset `48..52`: First index inside `INDX` (in `u16` index units).
    pub idx_first: u32,
    /// Offset `52..56`: Index count (`3 * tris`, `2 * segs`, or `0`).
    pub idx_count: u32,
    /// Offset `56..60`: Index into `BOXS` (or `GCOL_NO_BOX_REF` = `0xFFFF_FFFF`).
    pub box_ref: u32,
    /// Offset `60..64`: Reserved padding (must be `0`).
    pub _reserved1: u32,
}

const _: () = assert!(core::mem::size_of::<GcolShape>() == 64);
const _: () = assert!(core::mem::align_of::<GcolShape>() == 4);

impl GcolShape {
    pub const SIZE: usize = 64;
    pub const ALIGN: usize = 4;

    #[inline]
    pub const fn zeroed() -> Self {
        Self {
            name_hash: 0,
            kind: 0,
            material_id: 0,
            flags: 0,
            group_id: 0,
            thickness_override_mm: 0,
            _reserved0: 0,
            aabb_min: [0.0; 3],
            aabb_max: [0.0; 3],
            vert_first: 0,
            vert_count: 0,
            idx_first: 0,
            idx_count: 0,
            box_ref: 0,
            _reserved1: 0,
        }
    }
}

impl Default for GcolShape {
    #[inline]
    fn default() -> Self {
        Self::zeroed()
    }
}

/// 48-byte oriented box descriptor entry inside `BOXS`.
#[repr(C)]
#[derive(Clone, Copy, Debug, PartialEq, Pod, Zeroable)]
pub struct GcolBox {
    /// Offset `0..12`: World-space OBB center `[cx, cy, cz]`.
    pub center: [f32; 3],
    /// Offset `12..24`: Local OBB half-extents `[hx, hy, hz]`.
    pub half_extents: [f32; 3],
    /// Offset `24..40`: Normalized orientation quaternion `[qx, qy, qz, qw]`.
    pub quat_xyzw: [f32; 4],
    /// Offset `40..44`: Precomputed 2D planar angle in radians (for `DIM2`).
    pub angle_rad: f32,
    /// Offset `44..48`: Reserved padding (must be `0`).
    pub _reserved: u32,
}

const _: () = assert!(core::mem::size_of::<GcolBox>() == 48);
const _: () = assert!(core::mem::align_of::<GcolBox>() == 4);

impl GcolBox {
    pub const SIZE: usize = 48;
    pub const ALIGN: usize = 4;

    #[inline]
    pub const fn zeroed() -> Self {
        Self {
            center: [0.0; 3],
            half_extents: [0.0; 3],
            quat_xyzw: [0.0; 4],
            angle_rad: 0.0,
            _reserved: 0,
        }
    }
}

impl Default for GcolBox {
    #[inline]
    fn default() -> Self {
        Self::zeroed()
    }
}

/// 32-byte (`align(16)`) committed static scene summary exported via `sim_scene_info_ptr()`.
#[repr(C, align(16))]
#[derive(Clone, Copy, Debug, PartialEq, Eq, Pod, Zeroable)]
pub struct SceneInfo {
    /// Offset `0..4`: Latest `GCOL_STATUS_*` code (`0 = OK`).
    pub status: u32,
    /// Offset `4..8`: Total static shapes active in the scene (`<= GCOL_MAX_SHAPES`).
    pub shape_count: u32,
    /// Offset `8..12`: Total static triangles in the scene.
    pub tri_count: u32,
    /// Offset `12..14`: Convex hull shape count (`<= 1024`).
    pub hull_count: u16,
    /// Offset `14..16`: Box shape count (`<= 1024`).
    pub box_count: u16,
    /// Offset `16..20`: Estimated static scene heap consumption in bytes.
    pub heap_est_bytes: u32,
    /// Offset `20..24`: Committed GCOL `payload_hash` low 32 bits.
    pub hash_lo: u32,
    /// Offset `24..28`: Committed GCOL `payload_hash` high 32 bits.
    pub hash_hi: u32,
    /// Offset `28..32`: Monotonic toggle epoch incremented on every `sim_scene_group_set`.
    pub epoch: u32,
}

const _: () = assert!(core::mem::size_of::<SceneInfo>() == 32);
const _: () = assert!(core::mem::align_of::<SceneInfo>() == 16);

impl SceneInfo {
    pub const SIZE: usize = 32;
    pub const ALIGN: usize = 16;

    #[inline]
    pub const fn zeroed() -> Self {
        Self {
            status: 0,
            shape_count: 0,
            tri_count: 0,
            hull_count: 0,
            box_count: 0,
            heap_est_bytes: 0,
            hash_lo: 0,
            hash_hi: 0,
            epoch: 0,
        }
    }
}

impl Default for SceneInfo {
    #[inline]
    fn default() -> Self {
        Self::zeroed()
    }
}
