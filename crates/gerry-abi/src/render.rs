//! Render Boundary ABI in `gerry-sim.wasm` Linear Memory.
//!
//! Zero-copy Wasm->JS `Float32Array` view contract supporting both WebGPU
//! `StorageBufferAttribute(..., 4)` SSBO vertex-pulling and WebGL 2 `2048 x 64`
//! `RGBA32F DataTexture` fallback (`MAX_INSTANCES = 65_536` = `2.00 MiB`).

use bytemuck::{Pod, Zeroable};

/// Magic identifier `"GNE4"` (`0x3445_4E47`) stored at `RenderFrameHeader::magic` (`0..4`).
pub const RENDER_FRAME_MAGIC: u32 = 0x3445_4E47;

// `RenderFrameHeader::frame_flags` bitmasks.
pub const RENDER_FRAME_FLAG_DIM2: u32 = 1 << 0;
pub const RENDER_FRAME_FLAG_RELAXED_SIMD: u32 = 1 << 1;
pub const RENDER_FRAME_FLAG_CULL_LOCKED: u32 = 1 << 2;
pub const RENDER_FRAME_FLAG_POLISH_ACTIVE: u32 = 1 << 3;
pub const RENDER_FRAME_FLAG_DETERMINISTIC: u32 = 1 << 4;
pub const RENDER_FRAME_FLAG_HASH_VALID: u32 = 1 << 5;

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

/// Exact 128-byte (`align(64)`, 2 cache lines) frame header exported in `gerry-sim.wasm` linear memory.
#[repr(C, align(64))]
#[derive(Clone, Copy, Debug, PartialEq, Pod, Zeroable)]
pub struct RenderFrameHeader {
    /// Offset `0..4`: Must equal `RENDER_FRAME_MAGIC` (`0x3445_4E47`, `"GNE4"` LE).
    pub magic: u32,
    /// Offset `4..8`: Must equal `GERRY_ABI_VERSION`.
    pub abi_version: u32,
    /// Offset `8..12`: Monotonic render frame counter.
    pub frame_epoch: u32,
    /// Offset `12..16`: Current fixed-step simulation tick.
    pub sim_tick: u32,
    /// Offset `16..20`: Total visible compacted instances written this frame (`<= 65,536`).
    pub visible_instance_count: u32,
    /// Offset `20..24`: Number of non-empty draw buckets active this frame.
    pub active_bucket_count: u32,
    /// Offset `24..28`: Total live entities registered in simulation.
    pub total_entity_count: u32,
    /// Offset `28..32`: `RENDER_FRAME_FLAG_*` bitmask.
    pub frame_flags: u32,
    /// Offset `32..36`: 64B-aligned byte offset of `[RenderInstanceRecord; RENDER_MAX_INSTANCES]`.
    pub instance_byte_offset: u32,
    /// Offset `36..40`: 16B-aligned byte offset of `[RenderBucketDescriptor; RENDER_MAX_BUCKETS]`.
    pub bucket_byte_offset: u32,
    /// Offset `40..44`: Byte offset of `FEATURE_RENDER_ENTITY_META` `[u32; RENDER_MAX_INSTANCES]`.
    pub entity_meta_byte_offset: u32,
    /// Offset `44..48`: Fixed-timestep accumulator interpolation factor `alpha` in `[0.0, 1.0)`.
    pub interp_alpha: f32,
    /// Offset `48..64`: `[cam_x, cam_y, cam_z, far_plane]`.
    pub camera_origin_and_far: [f32; 4],
    /// Offset `64..80`: Normalized camera rotation quaternion `[qx, qy, qz, qw]`.
    pub camera_rot_quat: [f32; 4],
    /// Offset `80..84`: Low 32 bits of deterministic simulation state hash (includes `EntityRegistry`).
    pub state_hash_lo: u32,
    /// Offset `84..88`: High 32 bits of deterministic simulation state hash.
    pub state_hash_hi: u32,
    /// Offset `88..92`: Active vertical camera FOV in radians.
    pub camera_fov_y_rad: f32,
    /// Offset `92..96`: Active viewport aspect ratio (`width / height`).
    pub camera_aspect: f32,
    /// Offset `96..100`: Active near clip plane in meters.
    pub camera_near: f32,
    /// Offset `100..104`: Entities culled this frame via sub-pixel diameter or max-distance check.
    pub subpixel_culled_count: u32,
    /// Offset `104..108`: Presentation culling duration in Q24.8 microseconds.
    pub cull_duration_us_q8: u32,
    /// Offset `108..112`: Active Tier-A Rapier awake rigid bodies count.
    pub physics_awake_count: u32,
    /// Offset `112..128`: Reserved header words (must be `0`).
    pub _reserved: [u32; 4],
}

const _: () = assert!(core::mem::size_of::<RenderFrameHeader>() == 128);
const _: () = assert!(core::mem::align_of::<RenderFrameHeader>() == 64);

impl RenderFrameHeader {
    pub const SIZE: usize = 128;
    pub const ALIGN: usize = 64;

    /// Strictly all-zero bit pattern so static headers reside in `.bss` (`SHT_NOBITS`).
    #[inline]
    pub const fn zeroed() -> Self {
        Self {
            magic: 0,
            abi_version: 0,
            frame_epoch: 0,
            sim_tick: 0,
            visible_instance_count: 0,
            active_bucket_count: 0,
            total_entity_count: 0,
            frame_flags: 0,
            instance_byte_offset: 0,
            bucket_byte_offset: 0,
            entity_meta_byte_offset: 0,
            interp_alpha: 0.0,
            camera_origin_and_far: [0.0; 4],
            camera_rot_quat: [0.0; 4],
            state_hash_lo: 0,
            state_hash_hi: 0,
            camera_fov_y_rad: 0.0,
            camera_aspect: 0.0,
            camera_near: 0.0,
            subpixel_culled_count: 0,
            cull_duration_us_q8: 0,
            physics_awake_count: 0,
            _reserved: [0; 4],
        }
    }

    /// Valid initial header with `RENDER_FRAME_MAGIC`, `GERRY_ABI_VERSION`, default `far = 1000.0`, and identity camera quaternion.
    #[inline]
    pub const fn initial() -> Self {
        Self {
            magic: RENDER_FRAME_MAGIC,
            abi_version: crate::GERRY_ABI_VERSION,
            frame_epoch: 0,
            sim_tick: 0,
            visible_instance_count: 0,
            active_bucket_count: 0,
            total_entity_count: 0,
            frame_flags: 0,
            instance_byte_offset: 0,
            bucket_byte_offset: 0,
            entity_meta_byte_offset: 0,
            interp_alpha: 0.0,
            camera_origin_and_far: [0.0, 0.0, 0.0, 1000.0],
            camera_rot_quat: [0.0, 0.0, 0.0, 1.0],
            state_hash_lo: 0,
            state_hash_hi: 0,
            camera_fov_y_rad: core::f32::consts::FRAC_PI_3,
            camera_aspect: 16.0 / 9.0,
            camera_near: 0.1,
            subpixel_culled_count: 0,
            cull_duration_us_q8: 0,
            physics_awake_count: 0,
            _reserved: [0; 4],
        }
    }
}

impl Default for RenderFrameHeader {
    #[inline]
    fn default() -> Self {
        Self::zeroed()
    }
}

/// Exact 16-byte (`align(16)`) draw bucket descriptor indexing a contiguous slice of `RenderInstanceRecord`s.
#[repr(C, align(16))]
#[derive(Clone, Copy, Debug, PartialEq, Eq, Pod, Zeroable)]
pub struct RenderBucketDescriptor {
    /// Offset `0..2`: Source cohort bucket index (`0..63`).
    pub bucket_id: u16,
    /// Offset `2..3`: Resolved active LOD tier (`0..=2`).
    pub lod_tier: u8,
    /// Offset `3..4`: Bucket draw flags.
    pub flags: u8,
    /// Offset `4..8`: Starting index inside the compacted `RenderInstanceRecord` buffer.
    pub first_instance: u32,
    /// Offset `8..12`: Instance count for `THREE.InstancedBufferGeometry.instanceCount`.
    pub instance_count: u32,
    /// Offset `12..16`: Packed `(mesh_id << 16) | (material_id & 0xFFFF)`.
    pub mesh_and_material: u32,
}

const _: () = assert!(core::mem::size_of::<RenderBucketDescriptor>() == 16);
const _: () = assert!(core::mem::align_of::<RenderBucketDescriptor>() == 16);

impl RenderBucketDescriptor {
    pub const SIZE: usize = 16;
    pub const ALIGN: usize = 16;

    #[inline]
    pub const fn zeroed() -> Self {
        Self {
            bucket_id: 0,
            lod_tier: 0,
            flags: 0,
            first_instance: 0,
            instance_count: 0,
            mesh_and_material: 0,
        }
    }

    #[inline]
    pub const fn pack_mesh_and_material(mesh_id: u32, material_id: u32) -> u32 {
        ((mesh_id & 0xFFFF) << 16) | (material_id & 0xFFFF)
    }

    #[inline]
    pub const fn mesh_id(&self) -> u32 {
        (self.mesh_and_material >> 16) & 0xFFFF
    }

    #[inline]
    pub const fn material_id(&self) -> u32 {
        self.mesh_and_material & 0xFFFF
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
