use core::mem::{align_of, offset_of, size_of};
use gerry_abi::*;

pub fn generate_ts() -> String {
    let hdr_size = size_of::<GcolHeader>();
    let hdr_align = align_of::<GcolHeader>();
    let off_h_magic = offset_of!(GcolHeader, magic);
    let off_h_vmaj = offset_of!(GcolHeader, version_major);
    let off_h_vmin = offset_of!(GcolHeader, version_minor);
    let off_h_flags = offset_of!(GcolHeader, flags);
    let off_h_scnt = offset_of!(GcolHeader, section_count);
    let off_h_hbytes = offset_of!(GcolHeader, header_bytes);
    let off_h_tbytes = offset_of!(GcolHeader, total_bytes);
    let off_h_shapes = offset_of!(GcolHeader, shape_count);
    let off_h_min = offset_of!(GcolHeader, world_aabb_min);
    let off_h_max = offset_of!(GcolHeader, world_aabb_max);
    let off_h_hash = offset_of!(GcolHeader, payload_hash);
    let off_h_cook = offset_of!(GcolHeader, cook_info);

    let sec_size = size_of::<GcolSectionEntry>();
    let sec_align = align_of::<GcolSectionEntry>();
    let off_se_tag = offset_of!(GcolSectionEntry, tag);
    let off_se_off = offset_of!(GcolSectionEntry, offset);
    let off_se_size = offset_of!(GcolSectionEntry, size);
    let off_se_cnt = offset_of!(GcolSectionEntry, count);

    let mat_size = size_of::<GcolMaterial>();
    let mat_align = align_of::<GcolMaterial>();
    let off_m_abs = offset_of!(GcolMaterial, absorption_u16);
    let off_m_tau = offset_of!(GcolMaterial, tau_mm);
    let off_m_fric = offset_of!(GcolMaterial, friction_u8);
    let off_m_rest = offset_of!(GcolMaterial, restitution_u8);
    let off_m_surf = offset_of!(GcolMaterial, surface_class);
    let off_m_flags = offset_of!(GcolMaterial, mat_flags);
    let off_m_name = offset_of!(GcolMaterial, name_hash);

    let shp_size = size_of::<GcolShape>();
    let shp_align = align_of::<GcolShape>();
    let off_s_name = offset_of!(GcolShape, name_hash);
    let off_s_kind = offset_of!(GcolShape, kind);
    let off_s_mat = offset_of!(GcolShape, material_id);
    let off_s_flags = offset_of!(GcolShape, flags);
    let off_s_grp = offset_of!(GcolShape, group_id);
    let off_s_thick = offset_of!(GcolShape, thickness_override_mm);
    let off_s_min = offset_of!(GcolShape, aabb_min);
    let off_s_max = offset_of!(GcolShape, aabb_max);
    let off_s_vf = offset_of!(GcolShape, vert_first);
    let off_s_vc = offset_of!(GcolShape, vert_count);
    let off_s_if = offset_of!(GcolShape, idx_first);
    let off_s_ic = offset_of!(GcolShape, idx_count);
    let off_s_box = offset_of!(GcolShape, box_ref);

    let box_size = size_of::<GcolBox>();
    let box_align = align_of::<GcolBox>();
    let off_bx_c = offset_of!(GcolBox, center);
    let off_bx_h = offset_of!(GcolBox, half_extents);
    let off_bx_q = offset_of!(GcolBox, quat_xyzw);
    let off_bx_a = offset_of!(GcolBox, angle_rad);

    let si_size = size_of::<SceneInfo>();
    let si_align = align_of::<SceneInfo>();
    let off_si_status = offset_of!(SceneInfo, status);
    let off_si_shapes = offset_of!(SceneInfo, shape_count);
    let off_si_tris = offset_of!(SceneInfo, tri_count);
    let off_si_hulls = offset_of!(SceneInfo, hull_count);
    let off_si_boxes = offset_of!(SceneInfo, box_count);
    let off_si_heap = offset_of!(SceneInfo, heap_est_bytes);
    let off_si_hlo = offset_of!(SceneInfo, hash_lo);
    let off_si_hhi = offset_of!(SceneInfo, hash_hi);
    let off_si_epoch = offset_of!(SceneInfo, epoch);

    let static_mat_door = STATIC_MAT_DOOR as u32;
    let static_mat_cover = STATIC_MAT_COVER as u32;
    let static_mat_hall = STATIC_MAT_HALL as u32;

    format!(
        r#"
// ============================================================================
// 5. STATIC COLLISION GCOL v1 ABI (`GcolHeader`, `GcolSectionEntry`, `GcolMaterial`, `GcolShape`, `GcolBox`, `SceneInfo`)
// ============================================================================
export const GCOL_MAGIC = 0x{GCOL_MAGIC:08x} as const;
export const GCOL_VERSION_MAJOR = {GCOL_VERSION_MAJOR} as const;
export const GCOL_VERSION_MINOR = {GCOL_VERSION_MINOR} as const;
export const GCOL_HEADER_BYTES = {GCOL_HEADER_BYTES} as const;
export const GCOL_MAX_BLOB_BYTES = {GCOL_MAX_BLOB_BYTES} as const;
export const GCOL_MAX_SECTIONS = {GCOL_MAX_SECTIONS} as const;
export const GCOL_MAX_SHAPES = {GCOL_MAX_SHAPES} as const;
export const GCOL_MAX_TRIS = {GCOL_MAX_TRIS} as const;
export const GCOL_MAX_TRIS_MOBILE = {GCOL_MAX_TRIS_MOBILE} as const;
export const GCOL_MAX_HULL_VERTS = {GCOL_MAX_HULL_VERTS} as const;
export const GCOL_MAX_MATERIALS = {GCOL_MAX_MATERIALS} as const;
export const STATIC_BOX_CAPACITY = {STATIC_BOX_CAPACITY} as const;
export const GCOL_NO_BOX_REF = 0x{GCOL_NO_BOX_REF:08x} as const;

export const STATIC_MAT_DOOR = {static_mat_door} as const;
export const STATIC_MAT_COVER = {static_mat_cover} as const;
export const STATIC_MAT_HALL = {static_mat_hall} as const;

export const GcolSectionTag = {{
  Matl: 0x{GCOL_TAG_MATL:08x},
  Shap: 0x{GCOL_TAG_SHAP:08x},
  Boxs: 0x{GCOL_TAG_BOXS:08x},
  Vert: 0x{GCOL_TAG_VERT:08x},
  Indx: 0x{GCOL_TAG_INDX:08x},
  Grid: 0x{GCOL_TAG_GRID:08x},
}} as const;

export const GCOL_FLAG_DIM2 = 0x{GCOL_FLAG_DIM2:08x} as const;
export const GCOL_FLAG_QUANT_POS_RESERVED = 0x{GCOL_FLAG_QUANT_POS_RESERVED:08x} as const;
export const GCOL_FLAG_HAS_GRID_RESERVED = 0x{GCOL_FLAG_HAS_GRID_RESERVED:08x} as const;
export const GCOL_FLAG_DETERMINISTIC_COOK = 0x{GCOL_FLAG_DETERMINISTIC_COOK:08x} as const;

export const GCOL_MAT_FLAG_ENCLOSURE_WALL = 0x{GCOL_MAT_FLAG_ENCLOSURE_WALL:02x} as const;

export const GcolShapeKind = {{
  Box: {GCOL_SHAPE_BOX},
  Trimesh: {GCOL_SHAPE_TRIMESH},
  Hull: {GCOL_SHAPE_HULL},
  Polyline2D: {GCOL_SHAPE_POLYLINE2D},
  ConvexPoly2D: {GCOL_SHAPE_CONVEX_POLY2D},
  CylinderReserved: {GCOL_SHAPE_CYLINDER_RESERVED},
  SphereReserved: {GCOL_SHAPE_SPHERE_RESERVED},
  CapsuleReserved: {GCOL_SHAPE_CAPSULE_RESERVED},
}} as const;

export const GCOL_SHAPE_FLAG_PHYS = 0x{GCOL_SHAPE_FLAG_PHYS:04x} as const;
export const GCOL_SHAPE_FLAG_ACOUSTIC = 0x{GCOL_SHAPE_FLAG_ACOUSTIC:04x} as const;
export const GCOL_SHAPE_FLAG_SENSOR = 0x{GCOL_SHAPE_FLAG_SENSOR:04x} as const;
export const GCOL_SHAPE_FLAG_TOGGLEABLE = 0x{GCOL_SHAPE_FLAG_TOGGLEABLE:04x} as const;
export const GCOL_SHAPE_FLAG_START_DISABLED = 0x{GCOL_SHAPE_FLAG_START_DISABLED:04x} as const;
export const GCOL_SHAPE_FLAG_THIN_SHELL = 0x{GCOL_SHAPE_FLAG_THIN_SHELL:04x} as const;
export const GCOL_SHAPE_FLAG_CLOSED = 0x{GCOL_SHAPE_FLAG_CLOSED:04x} as const;
export const GCOL_SHAPE_FLAG_AXIS_ALIGNED = 0x{GCOL_SHAPE_FLAG_AXIS_ALIGNED:04x} as const;
export const GCOL_SHAPE_FLAG_SMOOTH = 0x{GCOL_SHAPE_FLAG_SMOOTH:04x} as const;
export const GCOL_SHAPE_FLAG_ONE_WAY = 0x{GCOL_SHAPE_FLAG_ONE_WAY:04x} as const;

export const GcolStatus = {{
  Ok: {GCOL_STATUS_OK},
  BadMagic: {GCOL_STATUS_BAD_MAGIC},
  BadVersion: {GCOL_STATUS_BAD_VERSION},
  SizeMismatch: {GCOL_STATUS_SIZE_MISMATCH},
  BadHash: {GCOL_STATUS_BAD_HASH},
  BadSection: {GCOL_STATUS_BAD_SECTION},
  LimitExceeded: {GCOL_STATUS_LIMIT_EXCEEDED},
  DimMismatch: {GCOL_STATUS_DIM_MISMATCH},
  BadIndex: {GCOL_STATUS_BAD_INDEX},
  NonFinite: {GCOL_STATUS_NON_FINITE},
  Degenerate: {GCOL_STATUS_DEGENERATE},
  Oom: {GCOL_STATUS_OOM},
}} as const;

export const GCOL_HEADER_STRUCT_BYTES = {hdr_size} as const;
export const GCOL_HEADER_ALIGN = {hdr_align} as const;
export const GCOL_HEADER_BYTE_OFFSETS = {{
  magic: {off_h_magic},
  versionMajor: {off_h_vmaj},
  versionMinor: {off_h_vmin},
  flags: {off_h_flags},
  sectionCount: {off_h_scnt},
  headerBytes: {off_h_hbytes},
  totalBytes: {off_h_tbytes},
  shapeCount: {off_h_shapes},
  worldAabbMin: {off_h_min},
  worldAabbMax: {off_h_max},
  payloadHash: {off_h_hash},
  cookInfo: {off_h_cook},
}} as const;

export const GCOL_SECTION_ENTRY_BYTES = {sec_size} as const;
export const GCOL_SECTION_ENTRY_ALIGN = {sec_align} as const;
export const GCOL_SECTION_ENTRY_BYTE_OFFSETS = {{
  tag: {off_se_tag},
  offset: {off_se_off},
  size: {off_se_size},
  count: {off_se_cnt},
}} as const;

export const GCOL_MATERIAL_BYTES = {mat_size} as const;
export const GCOL_MATERIAL_ALIGN = {mat_align} as const;
export const GCOL_MATERIAL_BYTE_OFFSETS = {{
  absorptionU16: {off_m_abs},
  tauMm: {off_m_tau},
  frictionU8: {off_m_fric},
  restitutionU8: {off_m_rest},
  surfaceClass: {off_m_surf},
  matFlags: {off_m_flags},
  nameHash: {off_m_name},
}} as const;

export const GCOL_SHAPE_BYTES = {shp_size} as const;
export const GCOL_SHAPE_ALIGN = {shp_align} as const;
export const GCOL_SHAPE_BYTE_OFFSETS = {{
  nameHash: {off_s_name},
  kind: {off_s_kind},
  materialId: {off_s_mat},
  flags: {off_s_flags},
  groupId: {off_s_grp},
  thicknessOverrideMm: {off_s_thick},
  aabbMin: {off_s_min},
  aabbMax: {off_s_max},
  vertFirst: {off_s_vf},
  vertCount: {off_s_vc},
  idxFirst: {off_s_if},
  idxCount: {off_s_ic},
  boxRef: {off_s_box},
}} as const;

export const GCOL_BOX_BYTES = {box_size} as const;
export const GCOL_BOX_ALIGN = {box_align} as const;
export const GCOL_BOX_BYTE_OFFSETS = {{
  center: {off_bx_c},
  halfExtents: {off_bx_h},
  quatXyzw: {off_bx_q},
  angleRad: {off_bx_a},
}} as const;

export const SCENE_INFO_BYTES = {si_size} as const;
export const SCENE_INFO_ALIGN = {si_align} as const;
export const SCENE_INFO_BYTE_OFFSETS = {{
  status: {off_si_status},
  shapeCount: {off_si_shapes},
  triCount: {off_si_tris},
  hullCount: {off_si_hulls},
  boxCount: {off_si_boxes},
  heapEstBytes: {off_si_heap},
  hashLo: {off_si_hlo},
  hashHi: {off_si_hhi},
  epoch: {off_si_epoch},
}} as const;
"#
    )
}
