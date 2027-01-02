//! Physics Query Pipeline Batch & Hit ABI (`crates/gerry-abi`).
//!
//! Zero-allocation `.bss`-resident `PhysicsQueryBuffer` (`49,216 B`, `align(64)`) shared between
//! TypeScript (`@gerry-engine/gameplay`) and `gerry-sim`'s Rapier/Parry `QueryPipeline`.

use bytemuck::{Pod, Zeroable};

/// Magic identifier `"PQY1"` little-endian (`0x3159_5150`) for [`PhysicsQueryHeader`].
pub const PHYSICS_QUERY_MAGIC: u32 = 0x3159_5150;
/// Maximum batched query requests per [`PhysicsQueryBuffer`] dispatch (`256`).
pub const PHYSICS_QUERY_REQ_CAP: usize = 256;
/// Maximum hit records emitted per [`PhysicsQueryBuffer`] dispatch (`512`).
pub const PHYSICS_QUERY_HIT_CAP: usize = 512;

// Query request kinds (`PhysicsQueryRequest::kind`).
pub const PHYSICS_QUERY_NONE: u8 = 0;
pub const PHYSICS_QUERY_RAY_CLOSEST: u8 = 1;
pub const PHYSICS_QUERY_RAY_ANY: u8 = 2;
pub const PHYSICS_QUERY_SPHERE_CAST: u8 = 3;
pub const PHYSICS_QUERY_CAPSULE_CAST: u8 = 4;
pub const PHYSICS_QUERY_BOX_CAST: u8 = 5;
pub const PHYSICS_QUERY_SPHERE_OVERLAP: u8 = 6;
pub const PHYSICS_QUERY_POINT_PROJECT: u8 = 7;

// Query request filter flags (`PhysicsQueryRequest::flags`).
pub const PQ_FLAG_SOLID: u8 = 1 << 0;
pub const PQ_FLAG_INCLUDE_SENSORS: u8 = 1 << 1;
pub const PQ_FLAG_STATIC_ONLY: u8 = 1 << 2;
pub const PQ_FLAG_DYNAMIC_ONLY: u8 = 1 << 3;

// Query hit status/metadata flags (`PhysicsQueryHit::flags`).
pub const PQ_HIT_VALID: u32 = 1 << 0;
pub const PQ_HIT_STATIC: u32 = 1 << 1;
pub const PQ_HIT_DYNAMIC: u32 = 1 << 2;
pub const PQ_HIT_SENSOR: u32 = 1 << 3;
pub const PQ_HIT_STARTED_INSIDE: u32 = 1 << 4;

/// Exact 64-byte (`align(16)`) physics query request entry inside `PhysicsQueryBuffer`.
#[repr(C, align(16))]
#[derive(Clone, Copy, Debug, PartialEq, Pod, Zeroable)]
pub struct PhysicsQueryRequest {
    /// Offset `0..1`: Query kind (`PHYSICS_QUERY_*`).
    pub kind: u8,
    /// Offset `1..2`: Request filter flags (`PQ_FLAG_*`).
    pub flags: u8,
    /// Offset `2..4`: Maximum hits to emit (`1` for closest, up to `PHYSICS_QUERY_HIT_CAP` for overlaps).
    pub max_hits: u16,
    /// Offset `4..8`: Packed `(membership_u16 << 16) | filter_u16` (`0` = all collision groups).
    pub groups_u32: u32,
    /// Offset `8..12`: Entity handle excluded from query (`GAME_NONE_ENTITY` = none).
    pub exclude_entity: u32,
    /// Offset `12..16`: Maximum distance / time-of-impact or overlap radius.
    pub max_toi: f32,
    /// Offset `16..28`: Query world-space origin or point `[x, y, z]`.
    pub origin: [f32; 3],
    /// Offset `28..32`: Opaque caller tag / reserved padding (`0`).
    pub user_tag: u32,
    /// Offset `32..44`: Normalized ray or cast direction `[dx, dy, dz]`.
    pub dir: [f32; 3],
    /// Offset `44..56`: Shape half-extents (`[hx, hy, hz]` for box; `[radius, half_height, 0]` for capsule/sphere).
    pub shape_extents: [f32; 3],
    /// Offset `56..64`: Normalized shape orientation quaternion encoded as `i16` SNORM (`[0, 0, 0, 0]` => identity).
    pub quat_snorm16: [i16; 4],
}

const _: () = assert!(core::mem::size_of::<PhysicsQueryRequest>() == 64);
const _: () = assert!(core::mem::align_of::<PhysicsQueryRequest>() == 16);
const _: () = assert!(core::mem::offset_of!(PhysicsQueryRequest, origin) == 16);
const _: () = assert!(core::mem::offset_of!(PhysicsQueryRequest, dir) == 32);
const _: () = assert!(core::mem::offset_of!(PhysicsQueryRequest, shape_extents) == 44);
const _: () = assert!(core::mem::offset_of!(PhysicsQueryRequest, quat_snorm16) == 56);

impl PhysicsQueryRequest {
    pub const SIZE: usize = 64;
    pub const ALIGN: usize = 16;

    /// Strictly all-zero bit pattern so static request buffers reside in `.bss` (`SHT_NOBITS`).
    #[inline]
    pub const fn zeroed() -> Self {
        Self {
            kind: PHYSICS_QUERY_NONE,
            flags: 0,
            max_hits: 0,
            groups_u32: 0,
            exclude_entity: 0,
            max_toi: 0.0,
            origin: [0.0; 3],
            user_tag: 0,
            dir: [0.0; 3],
            shape_extents: [0.0; 3],
            quat_snorm16: [0; 4],
        }
    }

    /// Decodes `quat_snorm16` into a unit `[x, y, z, w]` quaternion, returning identity `[0, 0, 0, 1]` when zeroed.
    #[inline]
    pub fn decoded_quat(&self) -> [f32; 4] {
        let [qx, qy, qz, qw] = self.quat_snorm16;
        if qx == 0 && qy == 0 && qz == 0 && qw == 0 {
            return [0.0, 0.0, 0.0, 1.0];
        }
        const INV_SNORM16: f32 = 1.0 / 32767.0;
        let x = (qx as f32) * INV_SNORM16;
        let y = (qy as f32) * INV_SNORM16;
        let z = (qz as f32) * INV_SNORM16;
        let w = (qw as f32) * INV_SNORM16;
        let len_sq = x * x + y * y + z * z + w * w;
        if len_sq.is_finite() && len_sq > 1.0e-12 {
            // Pure `#![no_std]` fast inverse sqrt + 3 Newton-Raphson refinements (`f32` accurate).
            let mut inv = f32::from_bits(0x5f37_59df_u32.saturating_sub(len_sq.to_bits() >> 1));
            inv = 0.5 * inv * (3.0 - len_sq * inv * inv);
            inv = 0.5 * inv * (3.0 - len_sq * inv * inv);
            inv = 0.5 * inv * (3.0 - len_sq * inv * inv);
            [x * inv, y * inv, z * inv, w * inv]
        } else {
            [0.0, 0.0, 0.0, 1.0]
        }
    }
}

impl Default for PhysicsQueryRequest {
    #[inline]
    fn default() -> Self {
        Self::zeroed()
    }
}

/// Exact 64-byte (`align(16)`) physics query hit record inside `PhysicsQueryBuffer`.
#[repr(C, align(16))]
#[derive(Clone, Copy, Debug, PartialEq, Pod, Zeroable)]
pub struct PhysicsQueryHit {
    /// Offset `0..4`: Hit dynamic entity handle (`GAME_NONE_ENTITY` if static collider).
    pub entity_handle: u32,
    /// Offset `4..8`: Hit static `StaticScene` shape index (`u32::MAX` if dynamic body).
    pub static_shape_idx: u32,
    /// Offset `8..12`: Time-of-impact distance or overlap penetration depth.
    pub toi: f32,
    /// Offset `12..16`: Hit status/metadata flags (`PQ_HIT_*`).
    pub flags: u32,
    /// Offset `16..28`: World-space contact or projected point `[x, y, z]`.
    pub point: [f32; 3],
    /// Offset `28..32`: Hit physics or static GCOL material ID.
    pub material_id: u32,
    /// Offset `32..44`: World-space surface normal `[nx, ny, nz]`.
    pub normal: [f32; 3],
    /// Offset `44..48`: Source request slot index within `PhysicsQueryBuffer::requests`.
    pub req_index: u32,
    /// Offset `48..52`: Hit trimesh triangle / feature index (`u32::MAX` when unavailable).
    pub triangle_idx: u32,
    /// Offset `52..56`: Hit collider packed `(membership << 16) | filter` bitmask.
    pub collider_groups: u32,
    /// Offset `56..60`: Hit collider/shape user flags (`0` when unset).
    pub user_flags: u32,
    /// Offset `60..64`: Reserved padding (must be `0`).
    pub _reserved: u32,
}

const _: () = assert!(core::mem::size_of::<PhysicsQueryHit>() == 64);
const _: () = assert!(core::mem::align_of::<PhysicsQueryHit>() == 16);
const _: () = assert!(core::mem::offset_of!(PhysicsQueryHit, point) == 16);
const _: () = assert!(core::mem::offset_of!(PhysicsQueryHit, normal) == 32);
const _: () = assert!(core::mem::offset_of!(PhysicsQueryHit, req_index) == 44);
const _: () = assert!(core::mem::offset_of!(PhysicsQueryHit, triangle_idx) == 48);

impl PhysicsQueryHit {
    pub const SIZE: usize = 64;
    pub const ALIGN: usize = 16;

    /// Strictly all-zero bit pattern so static hit buffers reside in `.bss` (`SHT_NOBITS`).
    #[inline]
    pub const fn zeroed() -> Self {
        Self {
            entity_handle: 0,
            static_shape_idx: 0,
            toi: 0.0,
            flags: 0,
            point: [0.0; 3],
            material_id: 0,
            normal: [0.0; 3],
            req_index: 0,
            triangle_idx: 0,
            collider_groups: 0,
            user_flags: 0,
            _reserved: 0,
        }
    }
}

impl Default for PhysicsQueryHit {
    #[inline]
    fn default() -> Self {
        Self::zeroed()
    }
}

/// 64-byte (`align(64)`) header at offset `0..64` inside `PhysicsQueryBuffer`.
#[repr(C, align(64))]
#[derive(Clone, Copy, Debug, PartialEq, Eq, Pod, Zeroable)]
pub struct PhysicsQueryHeader {
    /// Offset `0..4`: Must equal `PHYSICS_QUERY_MAGIC` (`0x3159_5150` `"PQY1"` LE).
    pub magic: u32,
    /// Offset `4..8`: Must equal `GERRY_ABI_VERSION`.
    pub abi_version: u32,
    /// Offset `8..12`: Request slot capacity (`PHYSICS_QUERY_REQ_CAP = 256`).
    pub req_cap: u32,
    /// Offset `12..16`: Hit slot capacity (`PHYSICS_QUERY_HIT_CAP = 512`).
    pub hit_cap: u32,
    /// Offset `16..20`: Valid request count populated by host (`<= req_cap`).
    pub req_count: u32,
    /// Offset `20..24`: Valid hit count emitted by `gerry-sim` (`<= hit_cap`).
    pub hit_count: u32,
    /// Offset `24..28`: Overflow hits dropped due to `hit_cap` exhaustion.
    pub dropped_hits: u32,
    /// Offset `28..32`: Simulation tick at query execution.
    pub tick: u32,
    /// Offset `32..64`: Reserved header words (must be `0`).
    pub _reserved: [u32; 8],
}

const _: () = assert!(core::mem::size_of::<PhysicsQueryHeader>() == 64);
const _: () = assert!(core::mem::align_of::<PhysicsQueryHeader>() == 64);

impl PhysicsQueryHeader {
    pub const SIZE: usize = 64;
    pub const ALIGN: usize = 64;

    /// Strictly all-zero bit pattern so static headers reside in `.bss` (`SHT_NOBITS`).
    #[inline]
    pub const fn zeroed() -> Self {
        Self {
            magic: 0,
            abi_version: 0,
            req_cap: 0,
            hit_cap: 0,
            req_count: 0,
            hit_count: 0,
            dropped_hits: 0,
            tick: 0,
            _reserved: [0; 8],
        }
    }
}

impl Default for PhysicsQueryHeader {
    #[inline]
    fn default() -> Self {
        Self::zeroed()
    }
}

/// Complete `49,216`-byte (`64 B` header + `256 * 64 B` requests + `512 * 64 B` hits) `.bss` query buffer.
#[repr(C, align(64))]
#[derive(Copy, Clone)]
pub struct PhysicsQueryBuffer {
    /// Bytes `0..64`: Query batch header.
    pub header: PhysicsQueryHeader,
    /// Bytes `64..16448`: Up to `256` 64-byte query requests.
    pub requests: [PhysicsQueryRequest; PHYSICS_QUERY_REQ_CAP],
    /// Bytes `16448..49216`: Up to `512` 64-byte query hit records.
    pub hits: [PhysicsQueryHit; PHYSICS_QUERY_HIT_CAP],
}

const _: () = assert!(core::mem::size_of::<PhysicsQueryBuffer>() == 49_216);
const _: () = assert!(core::mem::align_of::<PhysicsQueryBuffer>() == 64);
const _: () = assert!(core::mem::offset_of!(PhysicsQueryBuffer, requests) == 64);
const _: () = assert!(core::mem::offset_of!(PhysicsQueryBuffer, hits) == 16_448);
const _: () = {
    const fn assert_pod<T: Pod>() {}
    assert_pod::<PhysicsQueryHeader>();
    assert_pod::<PhysicsQueryRequest>();
    assert_pod::<PhysicsQueryHit>();
    assert!(
        core::mem::size_of::<PhysicsQueryHeader>()
            + PHYSICS_QUERY_REQ_CAP * core::mem::size_of::<PhysicsQueryRequest>()
            + PHYSICS_QUERY_HIT_CAP * core::mem::size_of::<PhysicsQueryHit>()
            == core::mem::size_of::<PhysicsQueryBuffer>()
    );
};

// SAFETY: `PhysicsQueryBuffer` is `#[repr(C, align(64))]`, `Copy`, densely packed `64 + 16384 +
// 32768 = 49216 B` of `Pod + Zeroable` fields with zero implicit padding or interior mutability.
unsafe impl Zeroable for PhysicsQueryBuffer {}
// SAFETY: Contiguous `Pod` header, request array, and hit array verified by compile-time sum check.
unsafe impl Pod for PhysicsQueryBuffer {}

impl PhysicsQueryBuffer {
    pub const SIZE: usize = 49_216;
    pub const ALIGN: usize = 64;

    /// Strictly all-zero bit pattern so static buffers reside in `.bss` (`SHT_NOBITS`).
    #[inline]
    pub const fn zeroed() -> Self {
        Self {
            header: PhysicsQueryHeader::zeroed(),
            requests: [PhysicsQueryRequest::zeroed(); PHYSICS_QUERY_REQ_CAP],
            hits: [PhysicsQueryHit::zeroed(); PHYSICS_QUERY_HIT_CAP],
        }
    }
}

impl Default for PhysicsQueryBuffer {
    #[inline]
    fn default() -> Self {
        Self::zeroed()
    }
}
