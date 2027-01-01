//! Render Boundary ABI in `gerry-sim.wasm` Linear Memory.
//!
//! Zero-copy Wasm->JS `Float32Array` view contract supporting both WebGPU
//! `StorageBufferAttribute(..., 4)` SSBO vertex-pulling and WebGL 2 `2048 x 64`
//! `RGBA32F DataTexture` fallback (`MAX_INSTANCES = 65_536` = `2.00 MiB`).

use bytemuck::{Pod, Zeroable};

/// Magic identifier `"3ENG"` (`0x3345_4E47`) stored at `RenderFrameHeader` offset `0..4`.
pub const RENDER_FRAME_MAGIC: u32 = 0x3345_4E47;

/// Fixed pre-allocated instance arena capacity (`64 * 1024 = 65,536` records = `2.00 MiB`).
pub const RENDER_MAX_INSTANCES: usize = 65_536;

/// Maximum compacted archetype draw buckets per frame.
pub const RENDER_MAX_BUCKETS: usize = 256;

/// `f32` scalar count per `RenderInstanceRecord` (`2 * vec4<f32> = 8` floats = `32 B`).
pub const RENDER_INSTANCE_FLOATS: usize = 8;

/// Bitmask extracting the `AoSoAWorld` entity slot index (`bits 0..16`) from a packed
/// [`crate::FEATURE_RENDER_ENTITY_META`] word (`(pose_epoch << 16) | (entity_index & 0xFFFF)`).
pub const RENDER_ENTITY_META_INDEX_MASK: u32 = 0x0000_FFFF;

/// Bit shift placing the 16-bit entity `pose_epoch` into `bits 16..32` of a packed
/// [`crate::FEATURE_RENDER_ENTITY_META`] word.
pub const RENDER_ENTITY_META_EPOCH_SHIFT: u32 = 16;

/// Capacity (in `u32` words) of the compacted [`crate::FEATURE_RENDER_ENTITY_META`] table (`256 KiB`).
pub const RENDER_ENTITY_META_MAX_ENTRIES: usize = RENDER_MAX_INSTANCES;

/// Packs an `AoSoAWorld` entity slot index and wrapping 16-bit discontinuity `pose_epoch`
/// into one `u32` metadata entry (`(entity_index & 0xFFFF) | ((pose_epoch as u32) << 16)`).
#[inline]
pub const fn pack_render_entity_meta(entity_index: u32, pose_epoch: u16) -> u32 {
    (entity_index & RENDER_ENTITY_META_INDEX_MASK)
        | ((pose_epoch as u32) << RENDER_ENTITY_META_EPOCH_SHIFT)
}

/// WebGL 2 `RGBA32F DataTexture` width in texels (`1024` instances * `2` texels/instance = `2048`).
pub const RENDER_WEBGL2_TEX_WIDTH: u32 = 2048;

/// WebGL 2 `RGBA32F DataTexture` height in rows (`65,536 / 1024 = 64` rows).
pub const RENDER_WEBGL2_TEX_HEIGHT: u32 = 64;

/// Fixed Simulation Wasm linear memory cap in 64 KiB pages (`512` pages = `32.0 MiB`).
pub const SIM_WASM_MEMORY_PAGES: u32 = 512;

/// Fixed Simulation Wasm linear memory cap in bytes (`33,554,432 B`).
pub const SIM_WASM_MEMORY_BYTES: u32 = 33_554_432;

/// Exact 64-byte frame header exported in `gerry-sim.wasm` linear memory.
#[repr(C, align(64))]
#[derive(Clone, Copy, Debug, PartialEq, Pod, Zeroable)]
pub struct RenderFrameHeader {
    /// Offset `0..4`: Must equal `RENDER_FRAME_MAGIC` (`0x3345_4E47`).
    pub magic_version: u32,
    /// Offset `4..8`: Current Wasm linear memory size in 64 KiB pages (detachment guard).
    pub wasm_memory_pages: u32,
    /// Offset `8..12`: Monotonic render frame counter.
    pub frame_index: u32,
    /// Offset `12..16`: Fixed-timestep accumulator interpolation factor `alpha` in `[0.0, 1.0)`.
    pub interp_alpha: f32,
    /// Offset `16..20`: 64B-aligned byte offset of `[RenderInstanceRecord; RENDER_MAX_INSTANCES]`.
    pub instance_buf_byte_offset: u32,
    /// Offset `20..24`: Total visible compacted instances written this frame (`<= 65,536`).
    pub visible_instance_count: u32,
    /// Offset `24..28`: 16B-aligned byte offset of `[RenderBucketDescriptor; RENDER_MAX_BUCKETS]`.
    pub bucket_buf_byte_offset: u32,
    /// Offset `28..32`: Number of non-empty draw buckets active this frame.
    pub active_bucket_count: u32,
    /// Offset `32..48`: `[cam_x, cam_y, cam_z, far_plane]`.
    pub camera_origin_and_far: [f32; 4],
    /// Offset `48..64`: Normalized camera rotation quaternion `[qx, qy, qz, qw]`.
    pub camera_rot_quat: [f32; 4],
}

const _: () = assert!(core::mem::size_of::<RenderFrameHeader>() == 64);
const _: () = assert!(core::mem::align_of::<RenderFrameHeader>() == 64);

impl RenderFrameHeader {
    pub const SIZE: usize = 64;
    pub const ALIGN: usize = 64;

    /// Strictly all-zero bit pattern so static headers reside in `.bss` (`SHT_NOBITS`).
    #[inline]
    pub const fn zeroed() -> Self {
        Self {
            magic_version: 0,
            wasm_memory_pages: 0,
            frame_index: 0,
            interp_alpha: 0.0,
            instance_buf_byte_offset: 0,
            visible_instance_count: 0,
            bucket_buf_byte_offset: 0,
            active_bucket_count: 0,
            camera_origin_and_far: [0.0; 4],
            camera_rot_quat: [0.0; 4],
        }
    }

    /// Valid initial header with `RENDER_FRAME_MAGIC`, default `far = 1000.0`, and identity camera quaternion.
    #[inline]
    pub const fn initial() -> Self {
        Self {
            magic_version: RENDER_FRAME_MAGIC,
            wasm_memory_pages: SIM_WASM_MEMORY_PAGES,
            frame_index: 0,
            interp_alpha: 0.0,
            instance_buf_byte_offset: 0,
            visible_instance_count: 0,
            bucket_buf_byte_offset: 0,
            active_bucket_count: 0,
            camera_origin_and_far: [0.0, 0.0, 0.0, 1000.0],
            camera_rot_quat: [0.0, 0.0, 0.0, 1.0],
        }
    }
}

impl Default for RenderFrameHeader {
    #[inline]
    fn default() -> Self {
        Self::zeroed()
    }
}

/// Exact 16-byte draw bucket descriptor indexing a contiguous slice of `RenderInstanceRecord`s.
#[repr(C, align(16))]
#[derive(Clone, Copy, Debug, PartialEq, Eq, Pod, Zeroable)]
pub struct RenderBucketDescriptor {
    /// Offset `0..4`: Registered static mesh handle ID.
    pub mesh_id: u32,
    /// Offset `4..8`: Registered TSL node material handle ID.
    pub material_id: u32,
    /// Offset `8..12`: Starting index inside the compacted `RenderInstanceRecord` buffer.
    pub first_instance: u32,
    /// Offset `12..16`: Instance count for `THREE.InstancedBufferGeometry.instanceCount`.
    pub instance_count: u32,
}

const _: () = assert!(core::mem::size_of::<RenderBucketDescriptor>() == 16);
const _: () = assert!(core::mem::align_of::<RenderBucketDescriptor>() == 16);

impl RenderBucketDescriptor {
    pub const SIZE: usize = 16;
    pub const ALIGN: usize = 16;

    #[inline]
    pub const fn zeroed() -> Self {
        Self {
            mesh_id: 0,
            material_id: 0,
            first_instance: 0,
            instance_count: 0,
        }
    }
}

impl Default for RenderBucketDescriptor {
    #[inline]
    fn default() -> Self {
        Self::zeroed()
    }
}

/// Exact 32-byte (`8 * f32` = `2 * vec4<f32>`) pure-IEEE-754 TRS + Quaternion instance record.
///
/// Cuts CPU->GPU upload bandwidth by 50% compared to a 64B `mat4` with zero integer-in-float
/// NaN-bitcast hazard across WebGPU SSBOs and WebGL 2 `RGBA32F` textures.
#[repr(C, align(16))]
#[derive(Clone, Copy, Debug, PartialEq, Pod, Zeroable)]
pub struct RenderInstanceRecord {
    /// Offset `0..16`: `[world_x, world_y, world_z, uniform_scale]` (`uniform_scale > 0.0` invariant).
    pub pos_scale: [f32; 4],
    /// Offset `16..32`: Unit orientation quaternion `[quat_x, quat_y, quat_z, quat_w]`.
    pub rot_quat: [f32; 4],
}

const _: () = assert!(core::mem::size_of::<RenderInstanceRecord>() == 32);
const _: () = assert!(core::mem::align_of::<RenderInstanceRecord>() == 16);

impl RenderInstanceRecord {
    pub const SIZE: usize = 32;
    pub const ALIGN: usize = 16;

    /// Strictly all-zero bit pattern so large static instance arenas reside in `.bss` (`SHT_NOBITS`).
    #[inline]
    pub const fn zeroed() -> Self {
        Self {
            pos_scale: [0.0; 4],
            rot_quat: [0.0; 4],
        }
    }

    #[inline]
    pub const fn identity() -> Self {
        Self {
            pos_scale: [0.0, 0.0, 0.0, 1.0],
            rot_quat: [0.0, 0.0, 0.0, 1.0],
        }
    }
}

impl Default for RenderInstanceRecord {
    #[inline]
    fn default() -> Self {
        Self::identity()
    }
}

/// Canonical static architectural box collider count shared between `gerry-sim` and `@gerry-engine/renderer-webgpu`:
/// 1 floor (`400m x 2m x 400m`) + 16 radial acoustic pillars + 7 acoustic occlusion chamber slabs = `24`.
pub const STATIC_SCENE_BOX_COUNT: usize = 24;

/// `f32` scalar count per `StaticBoxColliderDesc` (`8` floats = `32 B`).
pub const STATIC_BOX_COLLIDER_DESC_FLOATS: usize = 8;

// Static architecture material tags stored in `StaticBoxColliderDesc::meta[0]`.
pub const STATIC_MAT_FLOOR: f32 = 0.0;
pub const STATIC_MAT_PILLAR: f32 = 1.0;
pub const STATIC_MAT_OCCLUSION_WALL: f32 = 2.0;

/// Exact 32-byte (`8 * f32`) exported static architecture box descriptor layout-compatible
/// with `@gerry-engine/renderer-webgpu` `StaticArchitectureBuilder.buildFromWasmBoxes(mem, ptr, 24, 8)`:
/// `[cx, cy, cz, hx, hy, hz, material_tag, acoustic_absorption]`.
#[repr(C, align(16))]
#[derive(Copy, Clone, Debug, PartialEq, Pod, Zeroable)]
pub struct StaticBoxColliderDesc {
    /// Offset `0..12`: World-space box center `[center_x, center_y, center_z]`.
    pub center: [f32; 3],
    /// Offset `12..24`: Half-extents `[half_x, half_y, half_z]`.
    pub half_extents: [f32; 3],
    /// Offset `24..32`: `[material_tag_f32, acoustic_absorption_0_to_1]`.
    pub meta: [f32; 2],
}

const _: () = assert!(core::mem::size_of::<StaticBoxColliderDesc>() == 32);
const _: () = assert!(core::mem::align_of::<StaticBoxColliderDesc>() == 16);

impl StaticBoxColliderDesc {
    pub const SIZE: usize = 32;
    pub const ALIGN: usize = 16;
    pub const FLOATS: usize = STATIC_BOX_COLLIDER_DESC_FLOATS;

    /// Strictly all-zero bit pattern so static `STATIC_BOXES` resides in `.bss` (`SHT_NOBITS`).
    #[inline]
    pub const fn zeroed() -> Self {
        Self {
            center: [0.0; 3],
            half_extents: [0.0; 3],
            meta: [0.0; 2],
        }
    }
}

impl Default for StaticBoxColliderDesc {
    #[inline]
    fn default() -> Self {
        Self::zeroed()
    }
}

// ============================================================================
// v0.2 Crowd VAT Animation & Hero Skinning Streams (Additive; Existing Render ABI Untouched)
// ============================================================================

/// Magic identifier `"3ANM"` little-endian (`0x4D4E_4133`) for `RenderAnimHeader`.
pub const RENDER_ANIM_MAGIC: u32 = 0x4D4E_4133;

/// Magic identifier `"3HRO"` little-endian (`0x4F52_4833`) for `RenderHeroTable`.
pub const RENDER_HERO_TABLE_MAGIC: u32 = 0x4F52_4833;

/// `f32` scalar count per `RenderAnimRecord` (`1 * vec4<f32> = 4` floats = `16 B`).
pub const RENDER_ANIM_RECORD_FLOATS: usize = 4;

/// Fixed capacity of the animated VAT crowd instance stream (`40,960 * 16 B = 640 KiB`).
pub const RENDER_ANIM_MAX_INSTANCES: usize = 40_960;

/// Maximum hero `SkinnedMesh` instances promoted out of the VAT crowd (`32`).
pub const RENDER_HERO_MAX_COUNT: usize = 32;

/// Exact 16-byte (`4 * f32` = `1 * vec4<f32>`) pure-IEEE-754 crowd VAT animation record.
///
/// Parallel to `RenderInstanceRecord` over `[anim_first_instance..anim_first_instance + anim_instance_count)`.
#[repr(C, align(16))]
#[derive(Clone, Copy, Debug, PartialEq, Pod, Zeroable)]
pub struct RenderAnimRecord {
    /// Offset `0..4`: `clipA_id + phaseA` (`floor = clip id 0..=255`, `fract = phase in [0, 1 - 2^-15]`).
    pub clip_phase_a: f32,
    /// Offset `4..8`: `clipB_id + blend` (`floor = clip id 0..=255`, `fract = blend in [0, 1 - 2^-15]`).
    pub clip_blend_b: f32,
    /// Offset `8..12`: Integer-valued variation seed `0.0..=255.0` (tint / scale / rate jitter).
    pub variation: f32,
    /// Offset `12..16`: Scalar effect intensity `[0.0..=1.0]` (hit flash / dissolve).
    pub fx: f32,
}

const _: () = assert!(core::mem::size_of::<RenderAnimRecord>() == 16);
const _: () = assert!(core::mem::align_of::<RenderAnimRecord>() == 16);

impl RenderAnimRecord {
    pub const SIZE: usize = 16;
    pub const ALIGN: usize = 16;
    pub const FLOATS: usize = RENDER_ANIM_RECORD_FLOATS;

    /// Strictly all-zero bit pattern so static anim buffers reside in `.bss` (`SHT_NOBITS`).
    #[inline]
    pub const fn zeroed() -> Self {
        Self {
            clip_phase_a: 0.0,
            clip_blend_b: 0.0,
            variation: 0.0,
            fx: 0.0,
        }
    }
}

impl Default for RenderAnimRecord {
    #[inline]
    fn default() -> Self {
        Self::zeroed()
    }
}

/// Exact 64-byte (`align(64)`) per-frame VAT crowd & hero skinning header.
#[repr(C, align(64))]
#[derive(Clone, Copy, Debug, PartialEq, Eq, Pod, Zeroable)]
pub struct RenderAnimHeader {
    /// Offset `0..4`: Must equal `RENDER_ANIM_MAGIC` (`0x4D4E_4133`).
    pub magic: u32,
    /// Offset `4..8`: Animation stream feature/status flags.
    pub flags: u32,
    /// Offset `8..12`: 16B-aligned byte offset of `[RenderAnimRecord; RENDER_ANIM_MAX_INSTANCES]`.
    pub anim_buf_byte_offset: u32,
    /// Offset `12..16`: First compacted `RenderInstanceRecord` index holding an animated instance.
    pub anim_first_instance: u32,
    /// Offset `16..20`: Contiguous animated instance count (`<= RENDER_ANIM_MAX_INSTANCES`).
    pub anim_instance_count: u32,
    /// Offset `20..24`: FNV-1a-32 hash of the cooked VAT clip table JSON.
    pub clip_table_hash: u32,
    /// Offset `24..28`: 64B-aligned byte offset of `RenderHeroTable` (`0` when inactive).
    pub hero_table_byte_offset: u32,
    /// Offset `28..32`: Active hero count (`<= RENDER_HERO_MAX_COUNT`).
    pub hero_count: u32,
    /// Offset `32..64`: Reserved padding (must be `0`).
    pub _reserved: [u32; 8],
}

const _: () = assert!(core::mem::size_of::<RenderAnimHeader>() == 64);
const _: () = assert!(core::mem::align_of::<RenderAnimHeader>() == 64);

impl RenderAnimHeader {
    pub const SIZE: usize = 64;
    pub const ALIGN: usize = 64;

    #[inline]
    pub const fn zeroed() -> Self {
        Self {
            magic: 0,
            flags: 0,
            anim_buf_byte_offset: 0,
            anim_first_instance: 0,
            anim_instance_count: 0,
            clip_table_hash: 0,
            hero_table_byte_offset: 0,
            hero_count: 0,
            _reserved: [0; 8],
        }
    }
}

impl Default for RenderAnimHeader {
    #[inline]
    fn default() -> Self {
        Self::zeroed()
    }
}

/// Exact 64-byte (`align(16)`) hero `SkinnedMesh` instance descriptor.
#[repr(C, align(16))]
#[derive(Clone, Copy, Debug, PartialEq, Pod, Zeroable)]
pub struct RenderHeroRecord {
    /// Offset `0..16`: `[world_x, world_y, world_z, uniform_scale]`.
    pub pos_scale: [f32; 4],
    /// Offset `16..32`: Unit orientation quaternion `[qx, qy, qz, qw]`.
    pub rot_quat: [f32; 4],
    /// Offset `32..48`: Current clip/phase/blend/variation/fx state.
    pub anim: RenderAnimRecord,
    /// Offset `48..52`: Simulation entity slot/handle ID driving skeleton persistence.
    pub entity_id: u32,
    /// Offset `52..56`: Hero archetype index (`SkinnedMesh` template).
    pub archetype_id: u32,
    /// Offset `56..60`: Hero flags.
    pub flags: u32,
    /// Offset `60..64`: Reserved padding (must be `0`).
    pub _reserved: u32,
}

const _: () = assert!(core::mem::size_of::<RenderHeroRecord>() == 64);
const _: () = assert!(core::mem::align_of::<RenderHeroRecord>() == 16);

impl RenderHeroRecord {
    pub const SIZE: usize = 64;
    pub const ALIGN: usize = 16;

    #[inline]
    pub const fn zeroed() -> Self {
        Self {
            pos_scale: [0.0; 4],
            rot_quat: [0.0; 4],
            anim: RenderAnimRecord::zeroed(),
            entity_id: 0,
            archetype_id: 0,
            flags: 0,
            _reserved: 0,
        }
    }
}

impl Default for RenderHeroRecord {
    #[inline]
    fn default() -> Self {
        Self::zeroed()
    }
}

/// Exact `2,112`-byte (`64 B` cache-aligned header + `32 * 64 B` hero records) table.
#[repr(C, align(64))]
#[derive(Clone, Copy, Debug, PartialEq, Pod, Zeroable)]
pub struct RenderHeroTable {
    /// Offset `0..4`: Must equal `RENDER_HERO_TABLE_MAGIC` (`0x4F52_4833` `"3HRO"` LE).
    pub magic: u32,
    /// Offset `4..8`: Active hero count (`<= max_heroes`).
    pub count: u32,
    /// Offset `8..12`: Hero capacity (`RENDER_HERO_MAX_COUNT = 32`).
    pub max_heroes: u32,
    /// Offset `12..64`: Cache-line header alignment padding (must be `0`).
    pub _pad: [u32; 13],
    /// Offset `64..2112`: Up to `32` 64-byte `RenderHeroRecord` entries.
    pub heroes: [RenderHeroRecord; RENDER_HERO_MAX_COUNT],
}

const _: () = assert!(core::mem::size_of::<RenderHeroTable>() == 2112);
const _: () = assert!(core::mem::align_of::<RenderHeroTable>() == 64);

impl RenderHeroTable {
    pub const SIZE: usize = 2112;
    pub const ALIGN: usize = 64;

    #[inline]
    pub const fn zeroed() -> Self {
        Self {
            magic: 0,
            count: 0,
            max_heroes: 0,
            _pad: [0; 13],
            heroes: [RenderHeroRecord::zeroed(); RENDER_HERO_MAX_COUNT],
        }
    }
}

impl Default for RenderHeroTable {
    #[inline]
    fn default() -> Self {
        Self::zeroed()
    }
}
