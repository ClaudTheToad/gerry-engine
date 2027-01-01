use core::mem::{align_of, offset_of, size_of};
use gerry_abi::*;

pub fn generate_ts() -> String {
    let r_hdr_size = size_of::<RenderFrameHeader>();
    let r_hdr_align = align_of::<RenderFrameHeader>();
    let off_r_magic = offset_of!(RenderFrameHeader, magic_version);
    let off_r_pages = offset_of!(RenderFrameHeader, wasm_memory_pages);
    let off_r_frame = offset_of!(RenderFrameHeader, frame_index);
    let off_r_alpha = offset_of!(RenderFrameHeader, interp_alpha);
    let off_r_inst_off = offset_of!(RenderFrameHeader, instance_buf_byte_offset);
    let off_r_inst_cnt = offset_of!(RenderFrameHeader, visible_instance_count);
    let off_r_bkt_off = offset_of!(RenderFrameHeader, bucket_buf_byte_offset);
    let off_r_bkt_cnt = offset_of!(RenderFrameHeader, active_bucket_count);
    let off_r_cam_pos = offset_of!(RenderFrameHeader, camera_origin_and_far);
    let off_r_cam_rot = offset_of!(RenderFrameHeader, camera_rot_quat);

    let r_bkt_size = size_of::<RenderBucketDescriptor>();
    let r_bkt_align = align_of::<RenderBucketDescriptor>();
    let off_b_mesh = offset_of!(RenderBucketDescriptor, mesh_id);
    let off_b_mat = offset_of!(RenderBucketDescriptor, material_id);
    let off_b_first = offset_of!(RenderBucketDescriptor, first_instance);
    let off_b_cnt = offset_of!(RenderBucketDescriptor, instance_count);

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
  magicVersion: {off_r_magic},
  wasmMemoryPages: {off_r_pages},
  frameIndex: {off_r_frame},
  interpAlpha: {off_r_alpha},
  instanceBufByteOffset: {off_r_inst_off},
  visibleInstanceCount: {off_r_inst_cnt},
  bucketBufByteOffset: {off_r_bkt_off},
  activeBucketCount: {off_r_bkt_cnt},
  cameraOriginAndFar: {off_r_cam_pos},
  cameraRotQuat: {off_r_cam_rot},
}} as const;

export const RENDER_BUCKET_DESCRIPTOR_BYTES = {r_bkt_size} as const;
export const RENDER_BUCKET_DESCRIPTOR_ALIGN = {r_bkt_align} as const;
export const RENDER_BUCKET_BYTE_OFFSETS = {{
  meshId: {off_b_mesh},
  materialId: {off_b_mat},
  firstInstance: {off_b_first},
  instanceCount: {off_b_cnt},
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
