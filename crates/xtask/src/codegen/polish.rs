use core::mem::{align_of, offset_of, size_of};
use gerry_abi::*;

pub fn generate_ts() -> String {
    let snap_size = size_of::<PolishSnapshot>();
    let snap_align = align_of::<PolishSnapshot>();
    let snap_u32_words = snap_size / 4;
    let off_ps_magic = offset_of!(PolishSnapshot, magic);
    let off_ps_version = offset_of!(PolishSnapshot, version);
    let off_ps_flags = offset_of!(PolishSnapshot, flags);
    let off_ps_boot_phase = offset_of!(PolishSnapshot, boot_phase);
    let off_ps_boot_progress_bps = offset_of!(PolishSnapshot, boot_progress_bps);
    let off_ps_compile_canvas_2d = offset_of!(PolishSnapshot, compile_canvas_2d);
    let off_ps_compile_mesh_load = offset_of!(PolishSnapshot, compile_mesh_load);
    let off_ps_compile_surface_add = offset_of!(PolishSnapshot, compile_surface_add);
    let off_ps_compile_draw_miss = offset_of!(PolishSnapshot, compile_draw_miss);
    let off_ps_compile_async_spec = offset_of!(PolishSnapshot, compile_async_spec);
    let off_ps_frame_p50_us = offset_of!(PolishSnapshot, frame_p50_us);
    let off_ps_frame_p95_us = offset_of!(PolishSnapshot, frame_p95_us);
    let off_ps_frame_p99_us = offset_of!(PolishSnapshot, frame_p99_us);
    let off_ps_frame_max_us = offset_of!(PolishSnapshot, frame_max_us);
    let off_ps_gpu_p95_us = offset_of!(PolishSnapshot, gpu_p95_us);
    let off_ps_hitch_count = offset_of!(PolishSnapshot, hitch_count);
    let off_ps_render_scale_q8 = offset_of!(PolishSnapshot, render_scale_q8);
    let off_ps_lod_bias_q8 = offset_of!(PolishSnapshot, lod_bias_q8);
    let off_ps_vfx_budget_q8 = offset_of!(PolishSnapshot, vfx_budget_q8);
    let off_ps_governor_tier = offset_of!(PolishSnapshot, governor_tier);
    let off_ps_bound_classification = offset_of!(PolishSnapshot, bound_classification);
    let off_ps_vram_used_kib = offset_of!(PolishSnapshot, vram_used_kib);
    let off_ps_vram_budget_kib = offset_of!(PolishSnapshot, vram_budget_kib);
    let off_ps_residency_evictions = offset_of!(PolishSnapshot, residency_evictions);
    let off_ps_residency_in_flight = offset_of!(PolishSnapshot, residency_in_flight);
    let off_ps_subpixel_culled_count = offset_of!(PolishSnapshot, subpixel_culled_count);
    let off_ps_lod_transitions_frame = offset_of!(PolishSnapshot, lod_transitions_frame);
    let off_ps_pending_cmd_count = offset_of!(PolishSnapshot, pending_cmd_count);
    let off_ps_sim_p95_us = offset_of!(PolishSnapshot, sim_p95_us);
    let off_ps_encode_p95_us = offset_of!(PolishSnapshot, encode_p95_us);
    let off_ps_post_rebuild_miss_count = offset_of!(PolishSnapshot, post_rebuild_miss_count);
    let off_ps_bucket_lod_tier = offset_of!(PolishSnapshot, bucket_lod_tier);

    let rc_size = size_of::<PolishResidencyCmd>();
    let rc_align = align_of::<PolishResidencyCmd>();
    let rc_u32_words = rc_size / 4;
    let off_rc_asset_id = offset_of!(PolishResidencyCmd, asset_id);
    let off_rc_op = offset_of!(PolishResidencyCmd, op);
    let off_rc_target_tier = offset_of!(PolishResidencyCmd, target_tier);
    let off_rc_flags = offset_of!(PolishResidencyCmd, flags);
    let off_rc_est_bytes = offset_of!(PolishResidencyCmd, est_bytes);
    let off_rc_priority_q16 = offset_of!(PolishResidencyCmd, priority_q16);

    let rh_size = size_of::<PolishCmdRingHeader>();
    let rh_align = align_of::<PolishCmdRingHeader>();
    let off_rh_magic = offset_of!(PolishCmdRingHeader, magic);
    let off_rh_version = offset_of!(PolishCmdRingHeader, version);
    let off_rh_capacity = offset_of!(PolishCmdRingHeader, capacity);
    let off_rh_count = offset_of!(PolishCmdRingHeader, count);

    let rb_size = size_of::<PolishCmdRingBuffer>();
    let rb_align = align_of::<PolishCmdRingBuffer>();
    let off_rb_hdr = offset_of!(PolishCmdRingBuffer, header);
    let off_rb_magic = off_rb_hdr + off_rh_magic;
    let off_rb_version = off_rb_hdr + off_rh_version;
    let off_rb_capacity = off_rb_hdr + off_rh_capacity;
    let off_rb_count = off_rb_hdr + off_rh_count;
    let off_rb_cmds = offset_of!(PolishCmdRingBuffer, cmds);

    let cmd_payload = offset_of!(GameCommand, payload);

    let lod_size = size_of::<PolishBucketLodSpec>();
    let lod_align = align_of::<PolishBucketLodSpec>();
    let off_lod_bound_radius = offset_of!(PolishBucketLodSpec, bound_radius);
    let off_lod_simplify_scale = offset_of!(PolishBucketLodSpec, simplify_scale);
    let off_lod_lod1_error = offset_of!(PolishBucketLodSpec, lod1_error);
    let off_lod_lod2_error = offset_of!(PolishBucketLodSpec, lod2_error);
    let off_lod_subpixel_min_px = offset_of!(PolishBucketLodSpec, subpixel_min_px);
    let off_lod_max_distance = offset_of!(PolishBucketLodSpec, max_distance);

    let gov_size = size_of::<PolishGovernorCfgPayload>();
    let gov_align = align_of::<PolishGovernorCfgPayload>();
    let off_gov_mode = offset_of!(PolishGovernorCfgPayload, mode);
    let off_gov_flags = offset_of!(PolishGovernorCfgPayload, flags);
    let off_gov_render_scale_min_q8 = offset_of!(PolishGovernorCfgPayload, render_scale_min_q8);
    let off_gov_target_frame_us = offset_of!(PolishGovernorCfgPayload, target_frame_us);
    let off_gov_downgrade_frames = offset_of!(PolishGovernorCfgPayload, downgrade_frames);
    let off_gov_upgrade_frames = offset_of!(PolishGovernorCfgPayload, upgrade_frames);
    let off_gov_cooldown_frames = offset_of!(PolishGovernorCfgPayload, cooldown_frames);
    let off_gov_lod_bias_min_q8 = offset_of!(PolishGovernorCfgPayload, lod_bias_min_q8);
    let off_gov_lod_bias_max_q8 = offset_of!(PolishGovernorCfgPayload, lod_bias_max_q8);
    let off_gov_vfx_budget_min_q8 = offset_of!(PolishGovernorCfgPayload, vfx_budget_min_q8);
    let off_gov_vram_budget_kib = offset_of!(PolishGovernorCfgPayload, vram_budget_kib);

    let cull_size = size_of::<PolishCullPolicyPayload>();
    let cull_align = align_of::<PolishCullPolicyPayload>();
    let off_cull_viewport_height_px = offset_of!(PolishCullPolicyPayload, viewport_height_px);
    let off_cull_tan_half_fov_y = offset_of!(PolishCullPolicyPayload, tan_half_fov_y);
    let off_cull_subpixel_min_px = offset_of!(PolishCullPolicyPayload, subpixel_min_px);
    let off_cull_hysteresis_ratio = offset_of!(PolishCullPolicyPayload, hysteresis_ratio);
    let off_cull_policy_flags = offset_of!(PolishCullPolicyPayload, policy_flags);
    let off_cull_min_dwell_frames = offset_of!(PolishCullPolicyPayload, min_dwell_frames);

    format!(
        r#"
// ============================================================================
// 12. POLISH WARMUP, TELEMETRY, GOVERNOR, STREAMING & LOD ABI (`PolishSnapshot`, `PolishCmdRingBuffer`)
// ============================================================================
export const POLISH_ABI_VERSION = 0x{POLISH_ABI_VERSION:08x} as const;
export const POLISH_MAGIC = 0x{POLISH_MAGIC:08x} as const;
export const POLISH_CMD_RING_MAGIC = 0x{POLISH_CMD_RING_MAGIC:08x} as const;
export const POLISH_MAX_RESIDENCY_CMDS = {POLISH_MAX_RESIDENCY_CMDS} as const;
export const POLISH_MAX_TELEMETRY_FRAMES = {POLISH_MAX_TELEMETRY_FRAMES} as const;
export const POLISH_MAX_BUCKET_SPECS = {POLISH_MAX_BUCKET_SPECS} as const;
export const POLISH_Q8_ONE = {POLISH_Q8_ONE} as const;

export const POLISH_SNAPSHOT_FLAG_ENABLED = 0x{POLISH_SNAPSHOT_FLAG_ENABLED:08x} as const;
export const POLISH_SNAPSHOT_FLAG_DETERMINISTIC_LOCK = 0x{POLISH_SNAPSHOT_FLAG_DETERMINISTIC_LOCK:08x} as const;
export const POLISH_SNAPSHOT_FLAG_LOCK_CULL = 0x{POLISH_SNAPSHOT_FLAG_LOCK_CULL:08x} as const;
export const POLISH_SNAPSHOT_FLAG_CURTAIN_DROPPED = 0x{POLISH_SNAPSHOT_FLAG_CURTAIN_DROPPED:08x} as const;

export const POLISH_BOOT_PHASE_IDLE = {POLISH_BOOT_PHASE_IDLE} as const;
export const POLISH_BOOT_PHASE_BOOTSTRAP = {POLISH_BOOT_PHASE_BOOTSTRAP} as const;
export const POLISH_BOOT_PHASE_WASM_DEVICE = {POLISH_BOOT_PHASE_WASM_DEVICE} as const;
export const POLISH_BOOT_PHASE_SCENE_DECODE = {POLISH_BOOT_PHASE_SCENE_DECODE} as const;
export const POLISH_BOOT_PHASE_PRE_INSTANTIATE = {POLISH_BOOT_PHASE_PRE_INSTANTIATE} as const;
export const POLISH_BOOT_PHASE_PIPELINE_WARMUP = {POLISH_BOOT_PHASE_PIPELINE_WARMUP} as const;
export const POLISH_BOOT_PHASE_READY = {POLISH_BOOT_PHASE_READY} as const;

export const PolishBootPhase = {{
  Idle: {POLISH_BOOT_PHASE_IDLE},
  Bootstrap: {POLISH_BOOT_PHASE_BOOTSTRAP},
  WasmDevice: {POLISH_BOOT_PHASE_WASM_DEVICE},
  SceneDecode: {POLISH_BOOT_PHASE_SCENE_DECODE},
  PreInstantiate: {POLISH_BOOT_PHASE_PRE_INSTANTIATE},
  PipelineWarmup: {POLISH_BOOT_PHASE_PIPELINE_WARMUP},
  Ready: {POLISH_BOOT_PHASE_READY},
}} as const;

export const POLISH_COMPILE_STAGE_CANVAS_2D = {POLISH_COMPILE_STAGE_CANVAS_2D} as const;
export const POLISH_COMPILE_STAGE_MESH_LOAD = {POLISH_COMPILE_STAGE_MESH_LOAD} as const;
export const POLISH_COMPILE_STAGE_SURFACE_ADD = {POLISH_COMPILE_STAGE_SURFACE_ADD} as const;
export const POLISH_COMPILE_STAGE_RUNTIME_DRAW_MISS = {POLISH_COMPILE_STAGE_RUNTIME_DRAW_MISS} as const;
export const POLISH_COMPILE_STAGE_ASYNC_SPEC = {POLISH_COMPILE_STAGE_ASYNC_SPEC} as const;

export const PolishCompileStage = {{
  Canvas2D: {POLISH_COMPILE_STAGE_CANVAS_2D},
  MeshLoad: {POLISH_COMPILE_STAGE_MESH_LOAD},
  SurfaceAdd: {POLISH_COMPILE_STAGE_SURFACE_ADD},
  RuntimeDrawMiss: {POLISH_COMPILE_STAGE_RUNTIME_DRAW_MISS},
  AsyncSpec: {POLISH_COMPILE_STAGE_ASYNC_SPEC},
}} as const;

export const POLISH_BOUND_BALANCED = {POLISH_BOUND_BALANCED} as const;
export const POLISH_BOUND_GPU = {POLISH_BOUND_GPU} as const;
export const POLISH_BOUND_CPU = {POLISH_BOUND_CPU} as const;

export const PolishBoundKind = {{
  Balanced: {POLISH_BOUND_BALANCED},
  Gpu: {POLISH_BOUND_GPU},
  Cpu: {POLISH_BOUND_CPU},
}} as const;

export const POLISH_RESIDENCY_OP_NONE = {POLISH_RESIDENCY_OP_NONE} as const;
export const POLISH_RESIDENCY_OP_LOAD = {POLISH_RESIDENCY_OP_LOAD} as const;
export const POLISH_RESIDENCY_OP_UPGRADE_LOD = {POLISH_RESIDENCY_OP_UPGRADE_LOD} as const;
export const POLISH_RESIDENCY_OP_DOWNGRADE_LOD = {POLISH_RESIDENCY_OP_DOWNGRADE_LOD} as const;
export const POLISH_RESIDENCY_OP_EVICT = {POLISH_RESIDENCY_OP_EVICT} as const;
export const POLISH_RESIDENCY_OP_RETIRE_DISPOSE = {POLISH_RESIDENCY_OP_RETIRE_DISPOSE} as const;

export const PolishResidencyOp = {{
  None: {POLISH_RESIDENCY_OP_NONE},
  Load: {POLISH_RESIDENCY_OP_LOAD},
  UpgradeLod: {POLISH_RESIDENCY_OP_UPGRADE_LOD},
  DowngradeLod: {POLISH_RESIDENCY_OP_DOWNGRADE_LOD},
  Evict: {POLISH_RESIDENCY_OP_EVICT},
  RetireDispose: {POLISH_RESIDENCY_OP_RETIRE_DISPOSE},
}} as const;

export const POLISH_RESIDENCY_FLAG_PINNED = 0x{POLISH_RESIDENCY_FLAG_PINNED:04x} as const;
export const POLISH_RESIDENCY_FLAG_CHUNK_LOD = 0x{POLISH_RESIDENCY_FLAG_CHUNK_LOD:04x} as const;
export const POLISH_RESIDENCY_FLAG_KTX2_TEX = 0x{POLISH_RESIDENCY_FLAG_KTX2_TEX:04x} as const;
export const POLISH_RESIDENCY_FLAG_GLB_MESH = 0x{POLISH_RESIDENCY_FLAG_GLB_MESH:04x} as const;

export const POLISH_GOVERNOR_MODE_OFF = {POLISH_GOVERNOR_MODE_OFF} as const;
export const POLISH_GOVERNOR_MODE_AUTO_MOBILE_ONLY = {POLISH_GOVERNOR_MODE_AUTO_MOBILE_ONLY} as const;
export const POLISH_GOVERNOR_MODE_AUTO_ALL = {POLISH_GOVERNOR_MODE_AUTO_ALL} as const;

export const PolishGovernorMode = {{
  Off: {POLISH_GOVERNOR_MODE_OFF},
  AutoMobileOnly: {POLISH_GOVERNOR_MODE_AUTO_MOBILE_ONLY},
  AutoAll: {POLISH_GOVERNOR_MODE_AUTO_ALL},
}} as const;

export const POLISH_GOVERNOR_CFG_FLAG_DETERMINISTIC_LOCK = 0x{POLISH_GOVERNOR_CFG_FLAG_DETERMINISTIC_LOCK:02x} as const;

export const POLISH_CULL_POLICY_FLAG_SUBPIXEL = 0x{POLISH_CULL_POLICY_FLAG_SUBPIXEL:08x} as const;
export const POLISH_CULL_POLICY_FLAG_PER_ENTITY_LOD = 0x{POLISH_CULL_POLICY_FLAG_PER_ENTITY_LOD:08x} as const;
export const POLISH_CULL_POLICY_FLAG_FORCE_EVAL = 0x{POLISH_CULL_POLICY_FLAG_FORCE_EVAL:08x} as const;

export const POLISH_SNAPSHOT_BYTES = {snap_size} as const;
export const POLISH_SNAPSHOT_ALIGN = {snap_align} as const;
export const POLISH_SNAPSHOT_U32_WORDS = {snap_u32_words} as const;
export const POLISH_SNAPSHOT_BYTE_OFFSETS = {{
  magic: {off_ps_magic},
  version: {off_ps_version},
  flags: {off_ps_flags},
  bootPhase: {off_ps_boot_phase},
  bootProgressBps: {off_ps_boot_progress_bps},
  compileCanvas2d: {off_ps_compile_canvas_2d},
  compileMeshLoad: {off_ps_compile_mesh_load},
  compileSurfaceAdd: {off_ps_compile_surface_add},
  compileDrawMiss: {off_ps_compile_draw_miss},
  compileAsyncSpec: {off_ps_compile_async_spec},
  frameP50Us: {off_ps_frame_p50_us},
  frameP95Us: {off_ps_frame_p95_us},
  frameP99Us: {off_ps_frame_p99_us},
  frameMaxUs: {off_ps_frame_max_us},
  gpuP95Us: {off_ps_gpu_p95_us},
  hitchCount: {off_ps_hitch_count},
  renderScaleQ8: {off_ps_render_scale_q8},
  lodBiasQ8: {off_ps_lod_bias_q8},
  vfxBudgetQ8: {off_ps_vfx_budget_q8},
  governorTier: {off_ps_governor_tier},
  boundClassification: {off_ps_bound_classification},
  vramUsedKib: {off_ps_vram_used_kib},
  vramBudgetKib: {off_ps_vram_budget_kib},
  residencyEvictions: {off_ps_residency_evictions},
  residencyInFlight: {off_ps_residency_in_flight},
  subpixelCulledCount: {off_ps_subpixel_culled_count},
  lodTransitionsFrame: {off_ps_lod_transitions_frame},
  pendingCmdCount: {off_ps_pending_cmd_count},
  simP95Us: {off_ps_sim_p95_us},
  encodeP95Us: {off_ps_encode_p95_us},
  postRebuildMissCount: {off_ps_post_rebuild_miss_count},
  bucketLodTier: {off_ps_bucket_lod_tier},
}} as const;

export const POLISH_SNAPSHOT_U32_INDEX = {{
  magic: {u32_ps_magic},
  version: {u32_ps_version},
  flags: {u32_ps_flags},
  bootPhase: {u32_ps_boot_phase},
  bootProgressBps: {u32_ps_boot_progress_bps},
  compileCanvas2d: {u32_ps_compile_canvas_2d},
  compileMeshLoad: {u32_ps_compile_mesh_load},
  compileSurfaceAdd: {u32_ps_compile_surface_add},
  compileDrawMiss: {u32_ps_compile_draw_miss},
  compileAsyncSpec: {u32_ps_compile_async_spec},
  frameP50Us: {u32_ps_frame_p50_us},
  frameP95Us: {u32_ps_frame_p95_us},
  frameP99Us: {u32_ps_frame_p99_us},
  frameMaxUs: {u32_ps_frame_max_us},
  gpuP95Us: {u32_ps_gpu_p95_us},
  hitchCount: {u32_ps_hitch_count},
  vramUsedKib: {u32_ps_vram_used_kib},
  vramBudgetKib: {u32_ps_vram_budget_kib},
  residencyEvictions: {u32_ps_residency_evictions},
  residencyInFlight: {u32_ps_residency_in_flight},
  subpixelCulledCount: {u32_ps_subpixel_culled_count},
  lodTransitionsFrame: {u32_ps_lod_transitions_frame},
  pendingCmdCount: {u32_ps_pending_cmd_count},
  simP95Us: {u32_ps_sim_p95_us},
  encodeP95Us: {u32_ps_encode_p95_us},
  postRebuildMissCount: {u32_ps_post_rebuild_miss_count},
}} as const;

export const POLISH_SNAPSHOT_U16_INDEX = {{
  renderScaleQ8: {u16_ps_render_scale_q8},
  lodBiasQ8: {u16_ps_lod_bias_q8},
  vfxBudgetQ8: {u16_ps_vfx_budget_q8},
}} as const;

export const POLISH_SNAPSHOT_U8_INDEX = {{
  governorTier: {off_ps_governor_tier},
  boundClassification: {off_ps_bound_classification},
  bucketLodTierBase: {off_ps_bucket_lod_tier},
}} as const;

export const POLISH_RESIDENCY_CMD_BYTES = {rc_size} as const;
export const POLISH_RESIDENCY_CMD_ALIGN = {rc_align} as const;
export const POLISH_RESIDENCY_CMD_U32_WORDS = {rc_u32_words} as const;
export const POLISH_RESIDENCY_CMD_BYTE_OFFSETS = {{
  assetId: {off_rc_asset_id},
  op: {off_rc_op},
  targetTier: {off_rc_target_tier},
  flags: {off_rc_flags},
  estBytes: {off_rc_est_bytes},
  priorityQ16: {off_rc_priority_q16},
}} as const;

export const POLISH_CMD_RING_HEADER_BYTES = {rh_size} as const;
export const POLISH_CMD_RING_HEADER_ALIGN = {rh_align} as const;
export const POLISH_CMD_RING_HEADER_BYTE_OFFSETS = {{
  magic: {off_rh_magic},
  version: {off_rh_version},
  capacity: {off_rh_capacity},
  count: {off_rh_count},
}} as const;

export const POLISH_CMD_RING_BUFFER_BYTES = {rb_size} as const;
export const POLISH_CMD_RING_BUFFER_ALIGN = {rb_align} as const;
export const POLISH_CMD_RING_BUFFER_BYTE_OFFSETS = {{
  header: {off_rb_hdr},
  cmds: {off_rb_cmds},
}} as const;

export const POLISH_CMD_RING_BUFFER_U32_INDEX = {{
  magic: {u32_rb_magic},
  version: {u32_rb_version},
  capacity: {u32_rb_capacity},
  count: {u32_rb_count},
  cmdsBase: {u32_rb_cmds},
}} as const;

export const POLISH_BUCKET_LOD_SPEC_BYTES = {lod_size} as const;
export const POLISH_BUCKET_LOD_SPEC_ALIGN = {lod_align} as const;
export const POLISH_BUCKET_LOD_SPEC_BYTE_OFFSETS = {{
  boundRadius: {off_lod_bound_radius},
  simplifyScale: {off_lod_simplify_scale},
  lod1Error: {off_lod_lod1_error},
  lod2Error: {off_lod_lod2_error},
  subpixelMinPx: {off_lod_subpixel_min_px},
  maxDistance: {off_lod_max_distance},
}} as const;

/** `GameCommand` byte offsets of `PolishBucketLodSpec` (`GAME_OP_POLISH_SET_BUCKET_LOD_SPEC`). */
export const POLISH_LOD_COMMAND_BYTE_OFFSETS = {{
  boundRadius: {cmd_lod_bound_radius},
  simplifyScale: {cmd_lod_simplify_scale},
  lod1Error: {cmd_lod_lod1_error},
  lod2Error: {cmd_lod_lod2_error},
  subpixelMinPx: {cmd_lod_subpixel_min_px},
  maxDistance: {cmd_lod_max_distance},
}} as const;

export const POLISH_GOVERNOR_CFG_PAYLOAD_BYTES = {gov_size} as const;
export const POLISH_GOVERNOR_CFG_PAYLOAD_ALIGN = {gov_align} as const;
export const POLISH_GOVERNOR_CFG_PAYLOAD_BYTE_OFFSETS = {{
  mode: {off_gov_mode},
  flags: {off_gov_flags},
  renderScaleMinQ8: {off_gov_render_scale_min_q8},
  targetFrameUs: {off_gov_target_frame_us},
  downgradeFrames: {off_gov_downgrade_frames},
  upgradeFrames: {off_gov_upgrade_frames},
  cooldownFrames: {off_gov_cooldown_frames},
  lodBiasMinQ8: {off_gov_lod_bias_min_q8},
  lodBiasMaxQ8: {off_gov_lod_bias_max_q8},
  vfxBudgetMinQ8: {off_gov_vfx_budget_min_q8},
  vramBudgetKib: {off_gov_vram_budget_kib},
}} as const;

/** `GameCommand` byte offsets of `PolishGovernorCfgPayload` (`GAME_OP_POLISH_SET_GOVERNOR_CFG`). */
export const POLISH_GOVERNOR_COMMAND_BYTE_OFFSETS = {{
  mode: {cmd_gov_mode},
  flags: {cmd_gov_flags},
  renderScaleMinQ8: {cmd_gov_render_scale_min_q8},
  targetFrameUs: {cmd_gov_target_frame_us},
  downgradeFrames: {cmd_gov_downgrade_frames},
  upgradeFrames: {cmd_gov_upgrade_frames},
  cooldownFrames: {cmd_gov_cooldown_frames},
  lodBiasMinQ8: {cmd_gov_lod_bias_min_q8},
  lodBiasMaxQ8: {cmd_gov_lod_bias_max_q8},
  vfxBudgetMinQ8: {cmd_gov_vfx_budget_min_q8},
  vramBudgetKib: {cmd_gov_vram_budget_kib},
}} as const;

export const POLISH_CULL_POLICY_PAYLOAD_BYTES = {cull_size} as const;
export const POLISH_CULL_POLICY_PAYLOAD_ALIGN = {cull_align} as const;
export const POLISH_CULL_POLICY_PAYLOAD_BYTE_OFFSETS = {{
  viewportHeightPx: {off_cull_viewport_height_px},
  tanHalfFovY: {off_cull_tan_half_fov_y},
  subpixelMinPx: {off_cull_subpixel_min_px},
  hysteresisRatio: {off_cull_hysteresis_ratio},
  policyFlags: {off_cull_policy_flags},
  minDwellFrames: {off_cull_min_dwell_frames},
}} as const;

/** `GameCommand` byte offsets of `PolishCullPolicyPayload` (`GAME_OP_POLISH_SET_CULL_POLICY`). */
export const POLISH_CULL_COMMAND_BYTE_OFFSETS = {{
  viewportHeightPx: {cmd_cull_viewport_height_px},
  tanHalfFovY: {cmd_cull_tan_half_fov_y},
  subpixelMinPx: {cmd_cull_subpixel_min_px},
  hysteresisRatio: {cmd_cull_hysteresis_ratio},
  policyFlags: {cmd_cull_policy_flags},
  minDwellFrames: {cmd_cull_min_dwell_frames},
}} as const;
"#,
        u32_ps_magic = off_ps_magic / 4,
        u32_ps_version = off_ps_version / 4,
        u32_ps_flags = off_ps_flags / 4,
        u32_ps_boot_phase = off_ps_boot_phase / 4,
        u32_ps_boot_progress_bps = off_ps_boot_progress_bps / 4,
        u32_ps_compile_canvas_2d = off_ps_compile_canvas_2d / 4,
        u32_ps_compile_mesh_load = off_ps_compile_mesh_load / 4,
        u32_ps_compile_surface_add = off_ps_compile_surface_add / 4,
        u32_ps_compile_draw_miss = off_ps_compile_draw_miss / 4,
        u32_ps_compile_async_spec = off_ps_compile_async_spec / 4,
        u32_ps_frame_p50_us = off_ps_frame_p50_us / 4,
        u32_ps_frame_p95_us = off_ps_frame_p95_us / 4,
        u32_ps_frame_p99_us = off_ps_frame_p99_us / 4,
        u32_ps_frame_max_us = off_ps_frame_max_us / 4,
        u32_ps_gpu_p95_us = off_ps_gpu_p95_us / 4,
        u32_ps_hitch_count = off_ps_hitch_count / 4,
        u32_ps_vram_used_kib = off_ps_vram_used_kib / 4,
        u32_ps_vram_budget_kib = off_ps_vram_budget_kib / 4,
        u32_ps_residency_evictions = off_ps_residency_evictions / 4,
        u32_ps_residency_in_flight = off_ps_residency_in_flight / 4,
        u32_ps_subpixel_culled_count = off_ps_subpixel_culled_count / 4,
        u32_ps_lod_transitions_frame = off_ps_lod_transitions_frame / 4,
        u32_ps_pending_cmd_count = off_ps_pending_cmd_count / 4,
        u32_ps_sim_p95_us = off_ps_sim_p95_us / 4,
        u32_ps_encode_p95_us = off_ps_encode_p95_us / 4,
        u32_ps_post_rebuild_miss_count = off_ps_post_rebuild_miss_count / 4,
        u16_ps_render_scale_q8 = off_ps_render_scale_q8 / 2,
        u16_ps_lod_bias_q8 = off_ps_lod_bias_q8 / 2,
        u16_ps_vfx_budget_q8 = off_ps_vfx_budget_q8 / 2,
        u32_rb_magic = off_rb_magic / 4,
        u32_rb_version = off_rb_version / 4,
        u32_rb_capacity = off_rb_capacity / 4,
        u32_rb_count = off_rb_count / 4,
        u32_rb_cmds = off_rb_cmds / 4,
        cmd_lod_bound_radius = cmd_payload + off_lod_bound_radius,
        cmd_lod_simplify_scale = cmd_payload + off_lod_simplify_scale,
        cmd_lod_lod1_error = cmd_payload + off_lod_lod1_error,
        cmd_lod_lod2_error = cmd_payload + off_lod_lod2_error,
        cmd_lod_subpixel_min_px = cmd_payload + off_lod_subpixel_min_px,
        cmd_lod_max_distance = cmd_payload + off_lod_max_distance,
        cmd_gov_mode = cmd_payload + off_gov_mode,
        cmd_gov_flags = cmd_payload + off_gov_flags,
        cmd_gov_render_scale_min_q8 = cmd_payload + off_gov_render_scale_min_q8,
        cmd_gov_target_frame_us = cmd_payload + off_gov_target_frame_us,
        cmd_gov_downgrade_frames = cmd_payload + off_gov_downgrade_frames,
        cmd_gov_upgrade_frames = cmd_payload + off_gov_upgrade_frames,
        cmd_gov_cooldown_frames = cmd_payload + off_gov_cooldown_frames,
        cmd_gov_lod_bias_min_q8 = cmd_payload + off_gov_lod_bias_min_q8,
        cmd_gov_lod_bias_max_q8 = cmd_payload + off_gov_lod_bias_max_q8,
        cmd_gov_vfx_budget_min_q8 = cmd_payload + off_gov_vfx_budget_min_q8,
        cmd_gov_vram_budget_kib = cmd_payload + off_gov_vram_budget_kib,
        cmd_cull_viewport_height_px = cmd_payload + off_cull_viewport_height_px,
        cmd_cull_tan_half_fov_y = cmd_payload + off_cull_tan_half_fov_y,
        cmd_cull_subpixel_min_px = cmd_payload + off_cull_subpixel_min_px,
        cmd_cull_hysteresis_ratio = cmd_payload + off_cull_hysteresis_ratio,
        cmd_cull_policy_flags = cmd_payload + off_cull_policy_flags,
        cmd_cull_min_dwell_frames = cmd_payload + off_cull_min_dwell_frames,
    )
}
