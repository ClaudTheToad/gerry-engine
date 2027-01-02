use core::mem::{align_of, offset_of, size_of};
use gerry_abi::*;

pub fn generate_ts() -> String {
    let req_size = size_of::<PhysicsQueryRequest>();
    let req_align = align_of::<PhysicsQueryRequest>();
    let off_r_kind = offset_of!(PhysicsQueryRequest, kind);
    let off_r_flags = offset_of!(PhysicsQueryRequest, flags);
    let off_r_max_hits = offset_of!(PhysicsQueryRequest, max_hits);
    let off_r_groups = offset_of!(PhysicsQueryRequest, groups_u32);
    let off_r_excl = offset_of!(PhysicsQueryRequest, exclude_entity);
    let off_r_toi = offset_of!(PhysicsQueryRequest, max_toi);
    let off_r_origin = offset_of!(PhysicsQueryRequest, origin);
    let off_r_user_tag = offset_of!(PhysicsQueryRequest, user_tag);
    let off_r_dir = offset_of!(PhysicsQueryRequest, dir);
    let off_r_shape_extents = offset_of!(PhysicsQueryRequest, shape_extents);
    let off_r_quat_snorm16 = offset_of!(PhysicsQueryRequest, quat_snorm16);

    let hit_size = size_of::<PhysicsQueryHit>();
    let hit_align = align_of::<PhysicsQueryHit>();
    let off_h_ent = offset_of!(PhysicsQueryHit, entity_handle);
    let off_h_shape = offset_of!(PhysicsQueryHit, static_shape_idx);
    let off_h_toi = offset_of!(PhysicsQueryHit, toi);
    let off_h_flags = offset_of!(PhysicsQueryHit, flags);
    let off_h_point = offset_of!(PhysicsQueryHit, point);
    let off_h_mat = offset_of!(PhysicsQueryHit, material_id);
    let off_h_norm = offset_of!(PhysicsQueryHit, normal);
    let off_h_req = offset_of!(PhysicsQueryHit, req_index);
    let off_h_tri = offset_of!(PhysicsQueryHit, triangle_idx);
    let off_h_groups = offset_of!(PhysicsQueryHit, collider_groups);
    let off_h_uflags = offset_of!(PhysicsQueryHit, user_flags);

    let hdr_size = size_of::<PhysicsQueryHeader>();
    let hdr_align = align_of::<PhysicsQueryHeader>();
    let off_hdr_magic = offset_of!(PhysicsQueryHeader, magic);
    let off_hdr_ver = offset_of!(PhysicsQueryHeader, abi_version);
    let off_hdr_req_cap = offset_of!(PhysicsQueryHeader, req_cap);
    let off_hdr_hit_cap = offset_of!(PhysicsQueryHeader, hit_cap);
    let off_hdr_req_cnt = offset_of!(PhysicsQueryHeader, req_count);
    let off_hdr_hit_cnt = offset_of!(PhysicsQueryHeader, hit_count);
    let off_hdr_drop = offset_of!(PhysicsQueryHeader, dropped_hits);
    let off_hdr_tick = offset_of!(PhysicsQueryHeader, tick);

    let buf_size = size_of::<PhysicsQueryBuffer>();
    let buf_align = align_of::<PhysicsQueryBuffer>();
    let off_b_hdr = offset_of!(PhysicsQueryBuffer, header);
    let off_b_reqs = offset_of!(PhysicsQueryBuffer, requests);
    let off_b_hits = offset_of!(PhysicsQueryBuffer, hits);

    format!(
        r#"
// ============================================================================
// 11. PHYSICS QUERY PIPELINE ABI (`PhysicsQueryBuffer`, `PhysicsQueryRequest`, `PhysicsQueryHit`)
// ============================================================================
export const PHYSICS_QUERY_MAGIC = 0x{PHYSICS_QUERY_MAGIC:08x} as const;
export const PHYSICS_QUERY_REQ_CAP = {PHYSICS_QUERY_REQ_CAP} as const;
export const PHYSICS_QUERY_HIT_CAP = {PHYSICS_QUERY_HIT_CAP} as const;

export const PhysicsQueryKind = {{
  None: {PHYSICS_QUERY_NONE},
  RayClosest: {PHYSICS_QUERY_RAY_CLOSEST},
  RayAny: {PHYSICS_QUERY_RAY_ANY},
  SphereCast: {PHYSICS_QUERY_SPHERE_CAST},
  CapsuleCast: {PHYSICS_QUERY_CAPSULE_CAST},
  BoxCast: {PHYSICS_QUERY_BOX_CAST},
  SphereOverlap: {PHYSICS_QUERY_SPHERE_OVERLAP},
  PointProject: {PHYSICS_QUERY_POINT_PROJECT},
}} as const;

export const PQ_FLAG_SOLID = 0x{PQ_FLAG_SOLID:02x} as const;
export const PQ_FLAG_INCLUDE_SENSORS = 0x{PQ_FLAG_INCLUDE_SENSORS:02x} as const;
export const PQ_FLAG_STATIC_ONLY = 0x{PQ_FLAG_STATIC_ONLY:02x} as const;
export const PQ_FLAG_DYNAMIC_ONLY = 0x{PQ_FLAG_DYNAMIC_ONLY:02x} as const;

export const PQ_HIT_VALID = 0x{PQ_HIT_VALID:08x} as const;
export const PQ_HIT_STATIC = 0x{PQ_HIT_STATIC:08x} as const;
export const PQ_HIT_DYNAMIC = 0x{PQ_HIT_DYNAMIC:08x} as const;
export const PQ_HIT_SENSOR = 0x{PQ_HIT_SENSOR:08x} as const;
export const PQ_HIT_STARTED_INSIDE = 0x{PQ_HIT_STARTED_INSIDE:08x} as const;

export const PHYSICS_QUERY_REQUEST_BYTES = {req_size} as const;
export const PHYSICS_QUERY_REQUEST_ALIGN = {req_align} as const;
export const PHYSICS_QUERY_REQUEST_BYTE_OFFSETS = {{
  kind: {off_r_kind},
  flags: {off_r_flags},
  maxHits: {off_r_max_hits},
  groupsU32: {off_r_groups},
  excludeEntity: {off_r_excl},
  maxToi: {off_r_toi},
  origin: {off_r_origin},
  userTag: {off_r_user_tag},
  dir: {off_r_dir},
  shapeExtents: {off_r_shape_extents},
  quatSnorm16: {off_r_quat_snorm16},
}} as const;

export const PHYSICS_QUERY_HIT_BYTES = {hit_size} as const;
export const PHYSICS_QUERY_HIT_ALIGN = {hit_align} as const;
export const PHYSICS_QUERY_HIT_BYTE_OFFSETS = {{
  entityHandle: {off_h_ent},
  staticShapeIdx: {off_h_shape},
  toi: {off_h_toi},
  flags: {off_h_flags},
  point: {off_h_point},
  materialId: {off_h_mat},
  normal: {off_h_norm},
  reqIndex: {off_h_req},
  triangleIdx: {off_h_tri},
  colliderGroups: {off_h_groups},
  userFlags: {off_h_uflags},
}} as const;

export const PHYSICS_QUERY_HEADER_BYTES = {hdr_size} as const;
export const PHYSICS_QUERY_HEADER_ALIGN = {hdr_align} as const;
export const PHYSICS_QUERY_HEADER_BYTE_OFFSETS = {{
  magic: {off_hdr_magic},
  abiVersion: {off_hdr_ver},
  reqCap: {off_hdr_req_cap},
  hitCap: {off_hdr_hit_cap},
  reqCount: {off_hdr_req_cnt},
  hitCount: {off_hdr_hit_cnt},
  droppedHits: {off_hdr_drop},
  tick: {off_hdr_tick},
}} as const;

export const PHYSICS_QUERY_BUFFER_BYTES = {buf_size} as const;
export const PHYSICS_QUERY_BUFFER_ALIGN = {buf_align} as const;
export const PHYSICS_QUERY_BUFFER_BYTE_OFFSETS = {{
  header: {off_b_hdr},
  requests: {off_b_reqs},
  hits: {off_b_hits},
}} as const;
"#
    )
}
