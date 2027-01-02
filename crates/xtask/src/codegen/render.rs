use core::mem::{align_of, offset_of, size_of};
use gerry_abi::*;

pub fn generate_ts() -> String {
    let r_hdr_size = size_of::<RenderFrameHeader>();
    let r_hdr_align = align_of::<RenderFrameHeader>();
    let off_r_magic = offset_of!(RenderFrameHeader, magic);
    let off_r_ver = offset_of!(RenderFrameHeader, abi_version);
    let off_r_epoch = offset_of!(RenderFrameHeader, frame_epoch);
    let off_r_tick = offset_of!(RenderFrameHeader, sim_tick);
    let off_r_inst_cnt = offset_of!(RenderFrameHeader, visible_instance_count);
    let off_r_bkt_cnt = offset_of!(RenderFrameHeader, active_bucket_count);
    let off_r_total_ent = offset_of!(RenderFrameHeader, total_entity_count);
    let off_r_flags = offset_of!(RenderFrameHeader, frame_flags);
    let off_r_inst_off = offset_of!(RenderFrameHeader, instance_byte_offset);
    let off_r_bkt_off = offset_of!(RenderFrameHeader, bucket_byte_offset);
    let off_r_meta_off = offset_of!(RenderFrameHeader, entity_meta_byte_offset);
    let off_r_alpha = offset_of!(RenderFrameHeader, interp_alpha);
    let off_r_cam_pos = offset_of!(RenderFrameHeader, camera_origin_and_far);
    let off_r_cam_rot = offset_of!(RenderFrameHeader, camera_rot_quat);
    let off_r_hlo = offset_of!(RenderFrameHeader, state_hash_lo);
    let off_r_hhi = offset_of!(RenderFrameHeader, state_hash_hi);
    let off_r_fov = offset_of!(RenderFrameHeader, camera_fov_y_rad);
    let off_r_aspect = offset_of!(RenderFrameHeader, camera_aspect);
    let off_r_near = offset_of!(RenderFrameHeader, camera_near);
    let off_r_subpix = offset_of!(RenderFrameHeader, subpixel_culled_count);
    let off_r_cull_us = offset_of!(RenderFrameHeader, cull_duration_us_q8);
    let off_r_awake = offset_of!(RenderFrameHeader, physics_awake_count);

    let r_bkt_size = size_of::<RenderBucketDescriptor>();
    let r_bkt_align = align_of::<RenderBucketDescriptor>();
    let off_b_id = offset_of!(RenderBucketDescriptor, bucket_id);
    let off_b_lod = offset_of!(RenderBucketDescriptor, lod_tier);
    let off_b_flags = offset_of!(RenderBucketDescriptor, flags);
    let off_b_first = offset_of!(RenderBucketDescriptor, first_instance);
    let off_b_cnt = offset_of!(RenderBucketDescriptor, instance_count);
    let off_b_mm = offset_of!(RenderBucketDescriptor, mesh_and_material);

    let r_inst_size = size_of::<RenderInstanceRecord>();
    let r_inst_align = align_of::<RenderInstanceRecord>();
    let off_i_pos = offset_of!(RenderInstanceRecord, pos_scale);
    let off_i_rot = offset_of!(RenderInstanceRecord, rot_quat);

    let s_box_size = size_of::<StaticBoxColliderDesc>();
    let s_box_align = align_of::<StaticBoxColliderDesc>();
    let off_sb_center = offset_of!(StaticBoxColliderDesc, center);
    let off_sb_half = offset_of!(StaticBoxColliderDesc, half_extents);
    let off_sb_meta = offset_of!(StaticBoxColliderDesc, meta);
    let static_mat_floor = STATIC_MAT_FLOOR as u32;
    let static_mat_pillar = STATIC_MAT_PILLAR as u32;
    let static_mat_occlusion_wall = STATIC_MAT_OCCLUSION_WALL as u32;

    format!(
        r#"
// ============================================================================
// 2. RENDER BOUNDARY ABI (`RenderFrameHeader`, `RenderBucketDescriptor`, `RenderInstanceRecord`, `StaticBoxColliderDesc`)
// ============================================================================
export const RENDER_FRAME_MAGIC = 0x{RENDER_FRAME_MAGIC:08x} as const;
export const RENDER_FRAME_FLAG_DIM2 = 0x{RENDER_FRAME_FLAG_DIM2:08x} as const;
export const RENDER_FRAME_FLAG_RELAXED_SIMD = 0x{RENDER_FRAME_FLAG_RELAXED_SIMD:08x} as const;
export const RENDER_FRAME_FLAG_CULL_LOCKED = 0x{RENDER_FRAME_FLAG_CULL_LOCKED:08x} as const;
export const RENDER_FRAME_FLAG_POLISH_ACTIVE = 0x{RENDER_FRAME_FLAG_POLISH_ACTIVE:08x} as const;
export const RENDER_FRAME_FLAG_DETERMINISTIC = 0x{RENDER_FRAME_FLAG_DETERMINISTIC:08x} as const;
export const RENDER_FRAME_FLAG_HASH_VALID = 0x{RENDER_FRAME_FLAG_HASH_VALID:08x} as const;
export const RENDER_MAX_INSTANCES = {RENDER_MAX_INSTANCES} as const;
export const RENDER_MAX_BUCKETS = {RENDER_MAX_BUCKETS} as const;
export const RENDER_INSTANCE_FLOATS = {RENDER_INSTANCE_FLOATS} as const;
export const RENDER_WEBGL2_TEX_WIDTH = {RENDER_WEBGL2_TEX_WIDTH} as const;
export const RENDER_WEBGL2_TEX_HEIGHT = {RENDER_WEBGL2_TEX_HEIGHT} as const;
export const SIM_WASM_MEMORY_PAGES = {SIM_WASM_MEMORY_PAGES} as const;
export const SIM_WASM_MEMORY_BYTES = {SIM_WASM_MEMORY_BYTES} as const;

export const RENDER_FRAME_HEADER_BYTES = {r_hdr_size} as const;
export const RENDER_FRAME_HEADER_ALIGN = {r_hdr_align} as const;
export const RENDER_HEADER_BYTE_OFFSETS = {{
  magic: {off_r_magic},
  abiVersion: {off_r_ver},
  frameEpoch: {off_r_epoch},
  simTick: {off_r_tick},
  visibleInstanceCount: {off_r_inst_cnt},
  activeBucketCount: {off_r_bkt_cnt},
  totalEntityCount: {off_r_total_ent},
  frameFlags: {off_r_flags},
  instanceByteOffset: {off_r_inst_off},
  bucketByteOffset: {off_r_bkt_off},
  entityMetaByteOffset: {off_r_meta_off},
  interpAlpha: {off_r_alpha},
  cameraOriginAndFar: {off_r_cam_pos},
  cameraRotQuat: {off_r_cam_rot},
  stateHashLo: {off_r_hlo},
  stateHashHi: {off_r_hhi},
  cameraFovYRad: {off_r_fov},
  cameraAspect: {off_r_aspect},
  cameraNear: {off_r_near},
  subpixelCulledCount: {off_r_subpix},
  cullDurationUsQ8: {off_r_cull_us},
  physicsAwakeCount: {off_r_awake},
}} as const;

export const RENDER_BUCKET_DESCRIPTOR_BYTES = {r_bkt_size} as const;
export const RENDER_BUCKET_DESCRIPTOR_ALIGN = {r_bkt_align} as const;
export const RENDER_BUCKET_BYTE_OFFSETS = {{
  bucketId: {off_b_id},
  lodTier: {off_b_lod},
  flags: {off_b_flags},
  firstInstance: {off_b_first},
  instanceCount: {off_b_cnt},
  meshAndMaterial: {off_b_mm},
}} as const;

export const RENDER_INSTANCE_RECORD_BYTES = {r_inst_size} as const;
export const RENDER_INSTANCE_RECORD_ALIGN = {r_inst_align} as const;
export const RENDER_INSTANCE_BYTE_OFFSETS = {{
  posScale: {off_i_pos},
  rotQuat: {off_i_rot},
}} as const;

export const STATIC_SCENE_BOX_COUNT = {STATIC_SCENE_BOX_COUNT} as const;
export const STATIC_BOX_COLLIDER_DESC_SIZE = {s_box_size} as const;
export const STATIC_BOX_COLLIDER_DESC_ALIGN = {s_box_align} as const;
export const STATIC_BOX_COLLIDER_DESC_FLOATS = {STATIC_BOX_COLLIDER_DESC_FLOATS} as const;
export const STATIC_MAT_FLOOR = {static_mat_floor} as const;
export const STATIC_MAT_PILLAR = {static_mat_pillar} as const;
export const STATIC_MAT_OCCLUSION_WALL = {static_mat_occlusion_wall} as const;
export const STATIC_BOX_COLLIDER_BYTE_OFFSETS = {{
  center: {off_sb_center},
  halfExtents: {off_sb_half},
  meta: {off_sb_meta},
}} as const;

export const RENDER_META_ABI_VERSION = 0x{RENDER_META_ABI_VERSION:08x} as const;
export const RENDER_ENTITY_META_INDEX_MASK = 0x{RENDER_ENTITY_META_INDEX_MASK:08x} as const;
export const RENDER_ENTITY_META_EPOCH_SHIFT = {RENDER_ENTITY_META_EPOCH_SHIFT} as const;
export const RENDER_ENTITY_META_MAX_ENTRIES = {RENDER_ENTITY_META_MAX_ENTRIES} as const;
"#
    )
}
