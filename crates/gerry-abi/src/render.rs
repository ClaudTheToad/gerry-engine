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
