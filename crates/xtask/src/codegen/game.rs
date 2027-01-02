use core::mem::{align_of, offset_of, size_of};
use gerry_abi::*;

pub fn generate_ts() -> String {
    let cmd_size = size_of::<GameCommand>();
    let cmd_align = align_of::<GameCommand>();
    let cmd_u32 = cmd_size / 4;
    let off_c_op = offset_of!(GameCommand, opcode);
    let off_c_flags = offset_of!(GameCommand, flags);
    let off_c_aux = offset_of!(GameCommand, aux16);
    let off_c_target = offset_of!(GameCommand, target);
    let off_c_payload = offset_of!(GameCommand, payload);

    let off_sp_pos = off_c_payload + offset_of!(SpawnPayload, pos);
    let off_sp_scale = off_c_payload + offset_of!(SpawnPayload, scale);
    let off_sp_tags = off_c_payload + offset_of!(SpawnPayload, tags);
    let off_sp_bucket = off_c_payload + offset_of!(SpawnPayload, cohort_bucket);
    let off_sp_mat = off_c_payload + offset_of!(SpawnPayload, phys_material);
    let off_sp_flags = off_c_payload + offset_of!(SpawnPayload, spawn_flags);

    let off_v3_v = off_c_payload + offset_of!(Vec3Payload, v);
    let off_v3_p = off_c_payload + offset_of!(Vec3Payload, p);

    let off_pq_pos = off_c_payload + offset_of!(PoseQuatPayload, pos);
    let off_pq_quat = off_c_payload + offset_of!(PoseQuatPayload, quat_snorm16);

    let off_s3_pos = off_c_payload + offset_of!(Sound3DPayload, pos);
    let off_s3_gain = off_c_payload + offset_of!(Sound3DPayload, gain_unorm16);
    let off_s3_pitch = off_c_payload + offset_of!(Sound3DPayload, pitch_q8_8);
    let off_s3_dur = off_c_payload + offset_of!(Sound3DPayload, duration_ticks);
    let off_s3_fade = off_c_payload + offset_of!(Sound3DPayload, fade_ms);
    let off_s3_attach = off_c_payload + offset_of!(Sound3DPayload, attach_entity);

    let off_fl_set = off_c_payload + offset_of!(FlagsPayload, set_mask);
    let off_fl_clear = off_c_payload + offset_of!(FlagsPayload, clear_mask);

    let off_nv_coords = off_c_payload + offset_of!(NavPayload, coords);
    let off_nv_arg0 = off_c_payload + offset_of!(NavPayload, arg0);
    let off_nv_arg1 = off_c_payload + offset_of!(NavPayload, arg1);

    let off_jt_ent_b = off_c_payload + offset_of!(JointPayload, entity_b);
    let off_jt_anchor_a = off_c_payload + offset_of!(JointPayload, anchor_a);
    let off_jt_axis = off_c_payload + offset_of!(JointPayload, axis_snorm16);
    let off_jt_flags = off_c_payload + offset_of!(JointPayload, joint_flags);

    let chdr_size = size_of::<GameCommandBufferHeader>();
    let chdr_align = align_of::<GameCommandBufferHeader>();
    let cbuf_size = size_of::<GameCommandBuffer>();
    let cbuf_align = align_of::<GameCommandBuffer>();
    let off_ch_magic = offset_of!(GameCommandBufferHeader, magic);
    let off_ch_ver = offset_of!(GameCommandBufferHeader, abi_version);
    let off_ch_cap = offset_of!(GameCommandBufferHeader, capacity);
    let off_ch_cnt = offset_of!(GameCommandBufferHeader, count);
    let off_ch_drop = offset_of!(GameCommandBufferHeader, dropped);
    let off_ch_app = offset_of!(GameCommandBufferHeader, applied_total);
    let off_ch_epoch = offset_of!(GameCommandBufferHeader, frame_epoch);
    let off_ch_dt = offset_of!(GameCommandBufferHeader, frame_dt_bits);
    let off_cb_slots = offset_of!(GameCommandBuffer, slots);

    let ev_size = size_of::<GameEvent>();
    let ev_align = align_of::<GameEvent>();
    let ev_u32 = ev_size / 4;
    let off_ev_kind = offset_of!(GameEvent, kind);
    let off_ev_flags = offset_of!(GameEvent, flags);
    let off_ev_aux = offset_of!(GameEvent, aux16);
    let off_ev_a = offset_of!(GameEvent, a);
    let off_ev_b = offset_of!(GameEvent, b);
    let off_ev_pos = offset_of!(GameEvent, pos);
    let off_ev_mag = offset_of!(GameEvent, magnitude);
    let off_ev_tick = offset_of!(GameEvent, tick);

    let ehdr_size = size_of::<GameEventBufferHeader>();
    let ehdr_align = align_of::<GameEventBufferHeader>();
    let ebuf_size = size_of::<GameEventBuffer>();
    let ebuf_align = align_of::<GameEventBuffer>();
    let off_eh_magic = offset_of!(GameEventBufferHeader, magic);
    let off_eh_ver = offset_of!(GameEventBufferHeader, abi_version);
    let off_eh_cap = offset_of!(GameEventBufferHeader, capacity);
    let off_eh_cnt = offset_of!(GameEventBufferHeader, count);
    let off_eh_drop = offset_of!(GameEventBufferHeader, dropped);
    let off_eh_epoch = offset_of!(GameEventBufferHeader, frame_epoch);
    let off_eb_slots = offset_of!(GameEventBuffer, slots);

    let wc_size = size_of::<WorldConfig>();
    let wc_align = align_of::<WorldConfig>();
    let off_wc_magic = offset_of!(WorldConfig, magic);
    let off_wc_ver = offset_of!(WorldConfig, abi_version);
    let off_wc_struct_bytes = offset_of!(WorldConfig, struct_bytes);
    let off_wc_lhash_lo = offset_of!(WorldConfig, layout_hash_lo);
    let off_wc_lhash_hi = offset_of!(WorldConfig, layout_hash_hi);
    let off_wc_mode = offset_of!(WorldConfig, mode);
    let off_wc_flags = offset_of!(WorldConfig, flags);
    let off_wc_body_cap = offset_of!(WorldConfig, body_capacity);
    let off_wc_light_cap = offset_of!(WorldConfig, light_capacity);
    let off_wc_static_boxes = offset_of!(WorldConfig, static_box_count);
    let off_wc_shapes = offset_of!(WorldConfig, dynamic_shape_count);
    let off_wc_cohorts = offset_of!(WorldConfig, cohort_count);
    let off_wc_seed = offset_of!(WorldConfig, seed);
    let off_wc_fixed_hz = offset_of!(WorldConfig, fixed_tick_hz);
    let off_wc_max_substeps = offset_of!(WorldConfig, max_substeps);
    let off_wc_solver_iters = offset_of!(WorldConfig, solver_iterations);
    let off_wc_heap_mib = offset_of!(WorldConfig, heap_reserve_mib);
    let off_wc_debug_mask = offset_of!(WorldConfig, debug_draw_mask);
    let off_wc_grav = offset_of!(WorldConfig, gravity);
    let off_wc_cam_fov = offset_of!(WorldConfig, camera_fov_y_rad);
    let off_wc_cam_pos = offset_of!(WorldConfig, camera_pos);
    let off_wc_cam_aspect = offset_of!(WorldConfig, camera_aspect);
    let off_wc_cam_quat = offset_of!(WorldConfig, camera_quat);
    let off_wc_cam_near = offset_of!(WorldConfig, camera_near);
    let off_wc_cam_far = offset_of!(WorldConfig, camera_far);
    let off_wc_frustum_pad = offset_of!(WorldConfig, camera_frustum_pad);
    let off_wc_bounds_half = offset_of!(WorldConfig, world_bounds_half_extent);
    let off_wc_ai_budget = offset_of!(WorldConfig, ai_budget);
    let off_wc_polish_vram = offset_of!(WorldConfig, polish_vram_budget_kib);
    let off_wc_polish_frame = offset_of!(WorldConfig, polish_target_frame_us);
    let off_wc_polish_inflight = offset_of!(WorldConfig, polish_max_in_flight);
    let off_wc_polish_gov = offset_of!(WorldConfig, polish_governor_mode);
    let off_wc_polish_flags = offset_of!(WorldConfig, polish_flags);
    let off_wc_nav_cell = offset_of!(WorldConfig, nav_cell_size_q8);
    let off_wc_nav_goals = offset_of!(WorldConfig, nav_max_goals);
    let off_wc_nav_flags = offset_of!(WorldConfig, nav_flags);
    let off_wc_nav_gw = offset_of!(WorldConfig, nav_grid_w);
    let off_wc_nav_gh = offset_of!(WorldConfig, nav_grid_h);
    let off_wc_nav_ox = offset_of!(WorldConfig, nav_origin_x);
    let off_wc_nav_oz = offset_of!(WorldConfig, nav_origin_z);
    let off_wc_diff = offset_of!(WorldConfig, difficulty);
    let off_wc_anim_first = offset_of!(WorldConfig, anim_cohort_first);
    let off_wc_hash_lo = offset_of!(WorldConfig, scene_hash_lo);
    let off_wc_hash_hi = offset_of!(WorldConfig, scene_hash_hi);
    let off_wc_anim_cnt = offset_of!(WorldConfig, anim_cohort_count);
    let off_wc_anim_base = offset_of!(WorldConfig, anim_chunk_base);

    let ds_size = size_of::<DynamicShapeSpec>();
    let ds_align = align_of::<DynamicShapeSpec>();
    let off_ds_kind = offset_of!(DynamicShapeSpec, kind);
    let off_ds_mat = offset_of!(DynamicShapeSpec, phys_material);
    let off_ds_bucket = offset_of!(DynamicShapeSpec, cohort_bucket);
    let off_ds_flags = offset_of!(DynamicShapeSpec, flags);
    let off_ds_half = offset_of!(DynamicShapeSpec, half_extents);
    let off_ds_density = offset_of!(DynamicShapeSpec, density);
    let off_ds_friction = offset_of!(DynamicShapeSpec, friction);
    let off_ds_restitution = offset_of!(DynamicShapeSpec, restitution);
    let off_ds_groups = offset_of!(DynamicShapeSpec, collision_groups_u32);

    let ca_size = size_of::<CohortArchetype>();
    let ca_align = align_of::<CohortArchetype>();
    let off_ca_mesh = offset_of!(CohortArchetype, mesh_id);
    let off_ca_mat = offset_of!(CohortArchetype, material_id);
    let off_ca_flags = offset_of!(CohortArchetype, flags);
    let off_ca_ai_word = offset_of!(CohortArchetype, ai_word);
    let off_ca_bound_radius = offset_of!(CohortArchetype, bound_radius);
    let off_ca_lod_policy = offset_of!(CohortArchetype, lod_policy);

    let off_wc_ai_tier = off_wc_ai_budget + offset_of!(AiBudgetConfig, quality_tier);
    let off_wc_ai_think = off_wc_ai_budget + offset_of!(AiBudgetConfig, ai_think_per_tick);
    let off_wc_ai_los = off_wc_ai_budget + offset_of!(AiBudgetConfig, los_rays_per_tick);
    let off_wc_ai_slice = off_wc_ai_budget + offset_of!(AiBudgetConfig, nav_slice_cells);
    let off_wc_ai_astar = off_wc_ai_budget + offset_of!(AiBudgetConfig, astar_expansions_per_tick);
    let off_wc_ai_near = off_wc_ai_budget + offset_of!(AiBudgetConfig, avoid_max_near);
    let off_wc_ai_kcand = off_wc_ai_budget + offset_of!(AiBudgetConfig, avoid_k_cand);
    let off_wc_ai_agents = off_wc_ai_budget + offset_of!(AiBudgetConfig, max_agents);
    let off_wc_ai_noise = off_wc_ai_budget + offset_of!(AiBudgetConfig, noise_events_per_tick);
    let off_wc_ai_tokens = off_wc_ai_budget + offset_of!(AiBudgetConfig, attack_tokens);
    let off_wc_ai_lod_full = off_wc_ai_budget + offset_of!(AiBudgetConfig, lod_full_radius_m);
    let off_wc_ai_lod_red = off_wc_ai_budget + offset_of!(AiBudgetConfig, lod_reduced_radius_m);
    let off_wc_ai_lod_crowd = off_wc_ai_budget + offset_of!(AiBudgetConfig, lod_crowd_radius_m);
    let off_wc_ai_lod_period = off_wc_ai_budget + offset_of!(AiBudgetConfig, lod_period_ticks);
    let off_wc_ai_debug = off_wc_ai_budget + offset_of!(AiBudgetConfig, debug_mask);

    let wt_size = size_of::<WorldBuildTables>();
    let wt_align = align_of::<WorldBuildTables>();
    let off_wt_shapes = offset_of!(WorldBuildTables, shapes);
    let off_wt_cohorts = offset_of!(WorldBuildTables, cohorts);

    let ui_size = size_of::<GameUiStateBuffer>();
    let ui_align = align_of::<GameUiStateBuffer>();
    let off_ui_slots = offset_of!(GameUiStateBuffer, slots);

    format!(
        r#"
// ============================================================================
// 4. GAMEPLAY BOUNDARY ABI (`GameCommand`, `GameEvent`, `WorldConfig`, `GameUiStateBuffer`)
// ============================================================================
export const GAME_CMD_MAGIC = 0x{GAME_CMD_MAGIC:08x} as const;
export const GAME_EVENT_MAGIC = 0x{GAME_EVENT_MAGIC:08x} as const;
export const GAME_UI_STATE_MAGIC = 0x{GAME_UI_STATE_MAGIC:08x} as const;
export const GAME_CMD_CAPACITY = {GAME_CMD_CAPACITY} as const;
export const GAME_EVENT_CAPACITY = {GAME_EVENT_CAPACITY} as const;
export const WORLD_CONFIG_MAGIC = 0x{WORLD_CONFIG_MAGIC:08x} as const;
export const GAME_MAX_DYNAMIC_SHAPES = {GAME_MAX_DYNAMIC_SHAPES} as const;
export const GAME_MAX_COHORTS = {GAME_MAX_COHORTS} as const;
export const GAME_UI_SLOTS = {GAME_UI_SLOTS} as const;
export const GAME_NONE_ENTITY = 0x{GAME_NONE_ENTITY:08x} as const;

export const GameWorldMode = {{
  Stress: {GAME_WORLD_MODE_STRESS},
  Empty: {GAME_WORLD_MODE_EMPTY},
  Slice: {GAME_WORLD_MODE_SLICE},
  Horde: {GAME_WORLD_MODE_HORDE},
}} as const;

export const WORLD_FLAG_STRESS_DEMO = 0x{WORLD_FLAG_STRESS_DEMO:08x} as const;
export const WORLD_FLAG_BUILTIN_PLAYER = 0x{WORLD_FLAG_BUILTIN_PLAYER:08x} as const;
export const WORLD_FLAG_BUILTIN_FIRE = 0x{WORLD_FLAG_BUILTIN_FIRE:08x} as const;
export const WORLD_FLAG_BUILTIN_SLICE = 0x{WORLD_FLAG_BUILTIN_SLICE:08x} as const;
export const WORLD_FLAG_BUILTIN_HORDE = 0x{WORLD_FLAG_BUILTIN_HORDE:08x} as const;
export const WORLD_FLAG_NAV_ENABLED = 0x{WORLD_FLAG_NAV_ENABLED:08x} as const;
export const WORLD_FLAG_AI_ENABLED = 0x{WORLD_FLAG_AI_ENABLED:08x} as const;
export const WORLD_FLAG_HIERARCHY_ENABLED = 0x{WORLD_FLAG_HIERARCHY_ENABLED:08x} as const;
export const WORLD_FLAG_POLISH_ENABLED = 0x{WORLD_FLAG_POLISH_ENABLED:08x} as const;
export const WORLD_FLAG_DEBUG_DRAW_ENABLED = 0x{WORLD_FLAG_DEBUG_DRAW_ENABLED:08x} as const;
export const WORLD_FLAG_STRICT_ABI_HASH = 0x{WORLD_FLAG_STRICT_ABI_HASH:08x} as const;
export const WORLD_FLAG_DETERMINISTIC = 0x{WORLD_FLAG_DETERMINISTIC:08x} as const;

export const SPAWN_FLAG_RENDERABLE = 0x{SPAWN_FLAG_RENDERABLE:04x} as const;
export const SPAWN_FLAG_COLLISION_EVENTS = 0x{SPAWN_FLAG_COLLISION_EVENTS:04x} as const;
export const SPAWN_FLAG_SLEEPING = 0x{SPAWN_FLAG_SLEEPING:04x} as const;
export const SPAWN_FLAG_TIER_B = 0x{SPAWN_FLAG_TIER_B:04x} as const;

export const DynamicShapeKind = {{
  Sphere: {DYNAMIC_SHAPE_SPHERE},
  Box: {DYNAMIC_SHAPE_BOX},
  Capsule: {DYNAMIC_SHAPE_CAPSULE},
  Cylinder: {DYNAMIC_SHAPE_CYLINDER},
}} as const;

export const SHAPE_FLAG_CCD = 0x{SHAPE_FLAG_CCD:02x} as const;
export const SHAPE_FLAG_SENSOR = 0x{SHAPE_FLAG_SENSOR:02x} as const;
export const SHAPE_FLAG_KINEMATIC_POS = 0x{SHAPE_FLAG_KINEMATIC_POS:02x} as const;
export const SHAPE_FLAG_KINEMATIC_VEL = 0x{SHAPE_FLAG_KINEMATIC_VEL:02x} as const;
export const SHAPE_FLAG_LOCK_ROT_X = 0x{SHAPE_FLAG_LOCK_ROT_X:02x} as const;
export const SHAPE_FLAG_LOCK_ROT_Y = 0x{SHAPE_FLAG_LOCK_ROT_Y:02x} as const;
export const SHAPE_FLAG_LOCK_ROT_Z = 0x{SHAPE_FLAG_LOCK_ROT_Z:02x} as const;
export const SHAPE_FLAG_LOCK_TRANS_Y = 0x{SHAPE_FLAG_LOCK_TRANS_Y:02x} as const;

export const BODY_CONFIG_FLAG_CCD = 0x{BODY_CONFIG_FLAG_CCD:04x} as const;
export const BODY_CONFIG_FLAG_SENSOR = 0x{BODY_CONFIG_FLAG_SENSOR:04x} as const;
export const BODY_CONFIG_FLAG_KINEMATIC_POS = 0x{BODY_CONFIG_FLAG_KINEMATIC_POS:04x} as const;
export const BODY_CONFIG_FLAG_KINEMATIC_VEL = 0x{BODY_CONFIG_FLAG_KINEMATIC_VEL:04x} as const;
export const BODY_CONFIG_FLAG_LOCK_ROT_X = 0x{BODY_CONFIG_FLAG_LOCK_ROT_X:04x} as const;
export const BODY_CONFIG_FLAG_LOCK_ROT_Y = 0x{BODY_CONFIG_FLAG_LOCK_ROT_Y:04x} as const;
export const BODY_CONFIG_FLAG_LOCK_ROT_Z = 0x{BODY_CONFIG_FLAG_LOCK_ROT_Z:04x} as const;
export const BODY_CONFIG_FLAG_LOCK_TRANS_Y = 0x{BODY_CONFIG_FLAG_LOCK_TRANS_Y:04x} as const;
export const BODY_CONFIG_FLAG_DYNAMIC = 0x{BODY_CONFIG_FLAG_DYNAMIC:04x} as const;
export const BODY_CONFIG_FLAG_APPLY_DAMPING = 0x{BODY_CONFIG_FLAG_APPLY_DAMPING:04x} as const;
export const BODY_CONFIG_FLAG_APPLY_GRAVITY_SCALE = 0x{BODY_CONFIG_FLAG_APPLY_GRAVITY_SCALE:04x} as const;
export const BODY_CONFIG_FLAG_APPLY_GROUPS = 0x{BODY_CONFIG_FLAG_APPLY_GROUPS:04x} as const;
export const BODY_CONFIG_FLAG_WAKE = 0x{BODY_CONFIG_FLAG_WAKE:04x} as const;

export const JointKind = {{
  Fixed: {JOINT_KIND_FIXED},
  Revolute: {JOINT_KIND_REVOLUTE},
  Spherical: {JOINT_KIND_SPHERICAL},
  Prismatic: {JOINT_KIND_PRISMATIC},
  Spring: {JOINT_KIND_SPRING},
}} as const;

export const JOINT_FLAG_WORLD_ANCHOR = 0x{JOINT_FLAG_WORLD_ANCHOR:04x} as const;
export const JOINT_FLAG_CONTACTS_ENABLED = 0x{JOINT_FLAG_CONTACTS_ENABLED:04x} as const;
export const JOINT_FLAG_MOTOR_ENABLED = 0x{JOINT_FLAG_MOTOR_ENABLED:04x} as const;
export const JOINT_FLAG_LIMITS_ENABLED = 0x{JOINT_FLAG_LIMITS_ENABLED:04x} as const;
export const JOINT_FLAG_WAKE_BODIES = 0x{JOINT_FLAG_WAKE_BODIES:04x} as const;
export const JOINT_FLAG_BREAKABLE = 0x{JOINT_FLAG_BREAKABLE:04x} as const;

export const PARENT_FLAG_KEEP_WORLD_POSE = 0x{PARENT_FLAG_KEEP_WORLD_POSE:04x} as const;
export const PARENT_FLAG_INHERIT_ROT = 0x{PARENT_FLAG_INHERIT_ROT:04x} as const;
export const PARENT_FLAG_INHERIT_SCALE = 0x{PARENT_FLAG_INHERIT_SCALE:04x} as const;

/** Packs 16-bit Rapier collision membership and filter bitmasks into `groupsU32`. */
export function packCollisionGroups(membership: number, filter: number): number {{
  return (((membership & 0xffff) << 16) | (filter & 0xffff)) >>> 0;
}}

export const COHORT_FLAG_ANIMATED = 0x{COHORT_FLAG_ANIMATED:08x} as const;
export const COHORT_FLAG_NO_SHADOW = 0x{COHORT_FLAG_NO_SHADOW:08x} as const;

/** `CohortArchetype._reserved` AI binding word layout (`0` = no AI binding). */
export const COHORT_AI_FLAG_ENABLED = 0x{COHORT_AI_FLAG_ENABLED:08x} as const;
export const COHORT_AI_FLAG_TARGETABLE = 0x{COHORT_AI_FLAG_TARGETABLE:08x} as const;
export const COHORT_AI_FLAG_NAV = 0x{COHORT_AI_FLAG_NAV:08x} as const;
export const COHORT_AI_BRAIN_SHIFT = {COHORT_AI_BRAIN_SHIFT} as const;
export const COHORT_AI_BRAIN_MASK = 0x{COHORT_AI_BRAIN_MASK:08x} as const;
export const COHORT_AI_FACTION_SHIFT = {COHORT_AI_FACTION_SHIFT} as const;
export const COHORT_AI_FACTION_MASK = 0x{COHORT_AI_FACTION_MASK:08x} as const;
export const COHORT_AI_ARCHETYPE_SHIFT = {COHORT_AI_ARCHETYPE_SHIFT} as const;
export const COHORT_AI_ARCHETYPE_MASK = 0x{COHORT_AI_ARCHETYPE_MASK:08x} as const;
export const COHORT_AI_LOD_SHIFT = {COHORT_AI_LOD_SHIFT} as const;
export const COHORT_AI_LOD_MASK = 0x{COHORT_AI_LOD_MASK:08x} as const;
export const COHORT_ARCHETYPE_AI_WORD_BYTE_OFFSET = {off_ca_ai_word} as const;

/** Packs a `CohortArchetype._reserved` AI binding word (mirrors Rust `pack_cohort_ai_word`). */
export function packCohortAiWord(
  flags: number,
  brain: number,
  faction: number,
  archetype: number,
  lod: number,
): number {{
  return (
    ((flags & 0xff) |
      ((brain << COHORT_AI_BRAIN_SHIFT) & COHORT_AI_BRAIN_MASK) |
      ((faction << COHORT_AI_FACTION_SHIFT) & COHORT_AI_FACTION_MASK) |
      ((archetype << COHORT_AI_ARCHETYPE_SHIFT) & COHORT_AI_ARCHETYPE_MASK) |
      ((lod << COHORT_AI_LOD_SHIFT) & COHORT_AI_LOD_MASK)) >>>
    0
  );
}}

export const GAME_OP_RANGE_API_MIN = {GAME_OP_RANGE_API_MIN} as const;
export const GAME_OP_RANGE_API_MAX = {GAME_OP_RANGE_API_MAX} as const;
export const GAME_OP_RANGE_SLICE_MIN = {GAME_OP_RANGE_SLICE_MIN} as const;
export const GAME_OP_RANGE_SLICE_MAX = {GAME_OP_RANGE_SLICE_MAX} as const;
export const GAME_OP_RANGE_NAV_MIN = {GAME_OP_RANGE_NAV_MIN} as const;
export const GAME_OP_RANGE_NAV_MAX = {GAME_OP_RANGE_NAV_MAX} as const;
export const GAME_OP_RANGE_AI_MIN = {GAME_OP_RANGE_AI_MIN} as const;
export const GAME_OP_RANGE_AI_MAX = {GAME_OP_RANGE_AI_MAX} as const;
export const GAME_OP_RANGE_SCENE_MIN = {GAME_OP_RANGE_SCENE_MIN} as const;
export const GAME_OP_RANGE_SCENE_MAX = {GAME_OP_RANGE_SCENE_MAX} as const;
export const GAME_OP_RANGE_POLISH_MIN = {GAME_OP_RANGE_POLISH_MIN} as const;
export const GAME_OP_RANGE_POLISH_MAX = {GAME_OP_RANGE_POLISH_MAX} as const;

export const GameOpcode = {{
  Nop: {GAME_OP_NOP},
  SpawnBody: {GAME_OP_SPAWN_BODY},
  SpawnLight: {GAME_OP_SPAWN_LIGHT},
  Despawn: {GAME_OP_DESPAWN},
  Teleport: {GAME_OP_TELEPORT},
  SetLinVel: {GAME_OP_SET_LIN_VEL},
  SetAngVel: {GAME_OP_SET_ANG_VEL},
  ApplyImpulse: {GAME_OP_APPLY_IMPULSE},
  PlaySound3D: {GAME_OP_PLAY_SOUND_3D},
  StopVoice: {GAME_OP_STOP_VOICE},
  SetCameraPose: {GAME_OP_SET_CAMERA_POSE},
  SetCameraMode: {GAME_OP_SET_CAMERA_MODE},
  SetEntityFlags: {GAME_OP_SET_ENTITY_FLAGS},
  SetGravity: {GAME_OP_SET_GRAVITY},
  SetAnimClip: {GAME_OP_SET_ANIM_CLIP},
  SetBodyConfig: {GAME_OP_SET_BODY_CONFIG},
  CharCreate: {GAME_OP_CHAR_CREATE},
  CharMove: {GAME_OP_CHAR_MOVE},
  CharRemove: {GAME_OP_CHAR_REMOVE},
  JointCreate: {GAME_OP_JOINT_CREATE},
  JointSetMotor: {GAME_OP_JOINT_SET_MOTOR},
  JointRemove: {GAME_OP_JOINT_REMOVE},
  SetParent: {GAME_OP_SET_PARENT},
  SetLocalPose: {GAME_OP_SET_LOCAL_POSE},
  NavSetTiledGoal: {GAME_OP_NAV_SET_TILED_GOAL},
  SliceBreachDoor: {GAME_OP_SLICE_BREACH_DOOR},
  SliceRestart: {GAME_OP_SLICE_RESTART},
  NavConfigure: {GAME_OP_NAV_CONFIGURE},
  NavSetGoal: {GAME_OP_NAV_SET_GOAL},
  NavGoalAdd: {GAME_OP_NAV_GOAL_ADD},
  NavRelease: {GAME_OP_NAV_RELEASE},
  NavAssign: {GAME_OP_NAV_ASSIGN},
  NavStampCircle: {GAME_OP_NAV_STAMP_CIRCLE},
  NavUnstamp: {GAME_OP_NAV_UNSTAMP},
  NavSetAvoidance: {GAME_OP_NAV_SET_AVOIDANCE},
  AiConfigure: {GAME_OP_AI_CONFIGURE},
  AiAgentSet: {GAME_OP_AI_AGENT_SET},
  AiAgentRemove: {GAME_OP_AI_AGENT_REMOVE},
  AiFactionRelation: {GAME_OP_AI_FACTION_RELATION},
  AiSetTarget: {GAME_OP_AI_SET_TARGET},
  AiMarkTargetable: {GAME_OP_AI_MARK_TARGETABLE},
  AiEmitNoise: {GAME_OP_AI_EMIT_NOISE},
  AiTacticalQuery: {GAME_OP_AI_TACTICAL_QUERY},
  AiSetDebugMask: {GAME_OP_AI_SET_DEBUG_MASK},
  AiDefSet: {GAME_OP_AI_DEF_SET},
  AiSetLodTier: {GAME_OP_AI_SET_LOD_TIER},
  AiTuneAgent: {GAME_OP_AI_TUNE_AGENT},
  AiInfluenceStamp: {GAME_OP_AI_INFLUENCE_STAMP},
  SceneGroupSet: {GAME_OP_SCENE_GROUP_SET},
  PolishSetBucketLodSpec: {GAME_OP_POLISH_SET_BUCKET_LOD_SPEC},
  PolishSetGovernorCfg: {GAME_OP_POLISH_SET_GOVERNOR_CFG},
  PolishSetCullPolicy: {GAME_OP_POLISH_SET_CULL_POLICY},
  PolishLockCull: {GAME_OP_POLISH_LOCK_CULL},
}} as const;

export const GAME_EVENT_RANGE_API_MIN = {GAME_EVENT_RANGE_API_MIN} as const;
export const GAME_EVENT_RANGE_API_MAX = {GAME_EVENT_RANGE_API_MAX} as const;
export const GAME_EVENT_RANGE_SLICE_MIN = {GAME_EVENT_RANGE_SLICE_MIN} as const;
export const GAME_EVENT_RANGE_SLICE_MAX = {GAME_EVENT_RANGE_SLICE_MAX} as const;
export const GAME_EVENT_RANGE_ANIM_MIN = {GAME_EVENT_RANGE_ANIM_MIN} as const;
export const GAME_EVENT_RANGE_ANIM_MAX = {GAME_EVENT_RANGE_ANIM_MAX} as const;
export const GAME_EVENT_RANGE_AI_MIN = {GAME_EVENT_RANGE_AI_MIN} as const;
export const GAME_EVENT_RANGE_AI_MAX = {GAME_EVENT_RANGE_AI_MAX} as const;

export const GameEventKind = {{
  None: {GAME_EVENT_NONE},
  CollisionStart: {GAME_EVENT_COLLISION_START},
  CollisionStop: {GAME_EVENT_COLLISION_STOP},
  VoiceEnded: {GAME_EVENT_VOICE_ENDED},
  SpawnFailed: {GAME_EVENT_SPAWN_FAILED},
  CommandDropped: {GAME_EVENT_COMMAND_DROPPED},
  SliceDoorOpen: {GAME_EVENT_SLICE_DOOR_OPEN},
  SlicePlayerHit: {GAME_EVENT_SLICE_PLAYER_HIT},
  SliceEnemyKilled: {GAME_EVENT_SLICE_ENEMY_KILLED},
  SlicePickup: {GAME_EVENT_SLICE_PICKUP},
  SlicePhaseChange: {GAME_EVENT_SLICE_PHASE_CHANGE},
  SliceWin: {GAME_EVENT_SLICE_WIN},
  SliceLose: {GAME_EVENT_SLICE_LOSE},
  SliceSoundCaption: {GAME_EVENT_SLICE_SOUND_CAPTION},
  AnimClipMarker: {GAME_EVENT_ANIM_CLIP_MARKER},
  AiTargetAcquired: {GAME_EVENT_AI_TARGET_ACQUIRED},
  AiTargetLost: {GAME_EVENT_AI_TARGET_LOST},
  AiStateChanged: {GAME_EVENT_AI_STATE_CHANGED},
  AiAttackStarted: {GAME_EVENT_AI_ATTACK_STARTED},
  AiDamaged: {GAME_EVENT_AI_DAMAGED},
  AiKilled: {GAME_EVENT_AI_KILLED},
  AiNoiseHeard: {GAME_EVENT_AI_NOISE_HEARD},
  AiTacticalResult: {GAME_EVENT_AI_TACTICAL_RESULT},
}} as const;

export const GAME_COMMAND_BYTES = {cmd_size} as const;
export const GAME_COMMAND_ALIGN = {cmd_align} as const;
export const GAME_COMMAND_U32_WORDS = {cmd_u32} as const;
export const GAME_COMMAND_BYTE_OFFSETS = {{
  opcode: {off_c_op},
  flags: {off_c_flags},
  aux16: {off_c_aux},
  target: {off_c_target},
  payload: {off_c_payload},
  // Arm A: SpawnPayload
  spawnPos: {off_sp_pos},
  spawnScale: {off_sp_scale},
  spawnTags: {off_sp_tags},
  spawnCohortBucket: {off_sp_bucket},
  spawnPhysMaterial: {off_sp_mat},
  spawnFlags: {off_sp_flags},
  // Arm B: Vec3Payload
  vec3V: {off_v3_v},
  vec3P: {off_v3_p},
  // Arm C: PoseQuatPayload
  posePos: {off_pq_pos},
  poseQuatSnorm16: {off_pq_quat},
  // Arm D: Sound3DPayload
  soundPos: {off_s3_pos},
  soundGainUnorm16: {off_s3_gain},
  soundPitchQ8_8: {off_s3_pitch},
  soundDurationTicks: {off_s3_dur},
  soundFadeMs: {off_s3_fade},
  soundAttachEntity: {off_s3_attach},
  // Arm E: FlagsPayload
  flagsSetMask: {off_fl_set},
  flagsClearMask: {off_fl_clear},
  // Arm F: NavPayload
  navCoords: {off_nv_coords},
  navArg0: {off_nv_arg0},
  navArg1: {off_nv_arg1},
  // Arm H: JointPayload
  jointEntityB: {off_jt_ent_b},
  jointAnchorA: {off_jt_anchor_a},
  jointAxisSnorm16: {off_jt_axis},
  jointFlags: {off_jt_flags},
}} as const;

export const GAME_COMMAND_BUFFER_HEADER_BYTES = {chdr_size} as const;
export const GAME_COMMAND_BUFFER_HEADER_ALIGN = {chdr_align} as const;
export const GAME_COMMAND_BUFFER_BYTES = {cbuf_size} as const;
export const GAME_COMMAND_BUFFER_ALIGN = {cbuf_align} as const;
export const GAME_COMMAND_BUFFER_BYTE_OFFSETS = {{
  magic: {off_ch_magic},
  abiVersion: {off_ch_ver},
  capacity: {off_ch_cap},
  count: {off_ch_cnt},
  dropped: {off_ch_drop},
  appliedTotal: {off_ch_app},
  frameEpoch: {off_ch_epoch},
  frameDtBits: {off_ch_dt},
  slots: {off_cb_slots},
}} as const;

export const GAME_EVENT_BYTES = {ev_size} as const;
export const GAME_EVENT_ALIGN = {ev_align} as const;
export const GAME_EVENT_U32_WORDS = {ev_u32} as const;
export const GAME_EVENT_BYTE_OFFSETS = {{
  kind: {off_ev_kind},
  flags: {off_ev_flags},
  aux16: {off_ev_aux},
  a: {off_ev_a},
  b: {off_ev_b},
  pos: {off_ev_pos},
  magnitude: {off_ev_mag},
  tick: {off_ev_tick},
}} as const;

export const GAME_EVENT_BUFFER_HEADER_BYTES = {ehdr_size} as const;
export const GAME_EVENT_BUFFER_HEADER_ALIGN = {ehdr_align} as const;
export const GAME_EVENT_BUFFER_BYTES = {ebuf_size} as const;
export const GAME_EVENT_BUFFER_ALIGN = {ebuf_align} as const;
export const GAME_EVENT_BUFFER_BYTE_OFFSETS = {{
  magic: {off_eh_magic},
  abiVersion: {off_eh_ver},
  capacity: {off_eh_cap},
  count: {off_eh_cnt},
  dropped: {off_eh_drop},
  frameEpoch: {off_eh_epoch},
  slots: {off_eb_slots},
}} as const;

export const WORLD_CONFIG_BYTES = {wc_size} as const;
export const WORLD_CONFIG_ALIGN = {wc_align} as const;
export const WORLD_CONFIG_BYTE_OFFSETS = {{
  magic: {off_wc_magic},
  abiVersion: {off_wc_ver},
  structBytes: {off_wc_struct_bytes},
  layoutHashLo: {off_wc_lhash_lo},
  layoutHashHi: {off_wc_lhash_hi},
  mode: {off_wc_mode},
  flags: {off_wc_flags},
  bodyCapacity: {off_wc_body_cap},
  lightCapacity: {off_wc_light_cap},
  staticBoxCount: {off_wc_static_boxes},
  dynamicShapeCount: {off_wc_shapes},
  cohortCount: {off_wc_cohorts},
  seed: {off_wc_seed},
  fixedTickHz: {off_wc_fixed_hz},
  maxSubsteps: {off_wc_max_substeps},
  solverIterations: {off_wc_solver_iters},
  heapReserveMib: {off_wc_heap_mib},
  debugDrawMask: {off_wc_debug_mask},
  gravity: {off_wc_grav},
  cameraFovYRad: {off_wc_cam_fov},
  cameraPos: {off_wc_cam_pos},
  cameraAspect: {off_wc_cam_aspect},
  cameraQuat: {off_wc_cam_quat},
  cameraNear: {off_wc_cam_near},
  cameraFar: {off_wc_cam_far},
  cameraFrustumPad: {off_wc_frustum_pad},
  worldBoundsHalfExtent: {off_wc_bounds_half},
  aiBudget: {off_wc_ai_budget},
  polishVramBudgetKib: {off_wc_polish_vram},
  polishTargetFrameUs: {off_wc_polish_frame},
  polishMaxInFlight: {off_wc_polish_inflight},
  polishGovernorMode: {off_wc_polish_gov},
  polishFlags: {off_wc_polish_flags},
  navCellSizeQ8: {off_wc_nav_cell},
  navMaxGoals: {off_wc_nav_goals},
  navFlags: {off_wc_nav_flags},
  navGridW: {off_wc_nav_gw},
  navGridH: {off_wc_nav_gh},
  navOriginX: {off_wc_nav_ox},
  navOriginZ: {off_wc_nav_oz},
  difficulty: {off_wc_diff},
  animCohortFirst: {off_wc_anim_first},
  animCohortCount: {off_wc_anim_cnt},
  animChunkBase: {off_wc_anim_base},
  sceneHashLo: {off_wc_hash_lo},
  sceneHashHi: {off_wc_hash_hi},
}} as const;

/** Embedded `WorldConfig.ai_budget` deterministic AI/nav work-unit budget override offsets (`0` = preset). */
export const WORLD_CONFIG_AI_BUDGET_BYTE_OFFSETS = {{
  qualityTier: {off_wc_ai_tier},
  aiThinkPerTick: {off_wc_ai_think},
  losRaysPerTick: {off_wc_ai_los},
  navSliceCells: {off_wc_ai_slice},
  astarExpansionsPerTick: {off_wc_ai_astar},
  avoidMaxNear: {off_wc_ai_near},
  avoidKCand: {off_wc_ai_kcand},
  aiMaxAgents: {off_wc_ai_agents},
  noiseEventsPerTick: {off_wc_ai_noise},
  attackTokens: {off_wc_ai_tokens},
  lodFullRadiusM: {off_wc_ai_lod_full},
  lodReducedRadiusM: {off_wc_ai_lod_red},
  lodCrowdRadiusM: {off_wc_ai_lod_crowd},
  lodPeriodTicks: {off_wc_ai_lod_period},
  aiDebugMask: {off_wc_ai_debug},
}} as const;

export const DYNAMIC_SHAPE_SPEC_BYTES = {ds_size} as const;
export const DYNAMIC_SHAPE_SPEC_ALIGN = {ds_align} as const;
export const DYNAMIC_SHAPE_SPEC_BYTE_OFFSETS = {{
  kind: {off_ds_kind},
  physMaterial: {off_ds_mat},
  cohortBucket: {off_ds_bucket},
  flags: {off_ds_flags},
  halfExtents: {off_ds_half},
  density: {off_ds_density},
  friction: {off_ds_friction},
  restitution: {off_ds_restitution},
  collisionGroups: {off_ds_groups},
}} as const;

export const COHORT_ARCHETYPE_BYTES = {ca_size} as const;
export const COHORT_ARCHETYPE_ALIGN = {ca_align} as const;
export const COHORT_ARCHETYPE_BYTE_OFFSETS = {{
  meshId: {off_ca_mesh},
  materialId: {off_ca_mat},
  flags: {off_ca_flags},
  aiWord: {off_ca_ai_word},
  boundRadius: {off_ca_bound_radius},
  lodPolicy: {off_ca_lod_policy},
}} as const;

export const WORLD_BUILD_TABLES_BYTES = {wt_size} as const;
export const WORLD_BUILD_TABLES_ALIGN = {wt_align} as const;
export const WORLD_BUILD_TABLES_BYTE_OFFSETS = {{
  shapes: {off_wt_shapes},
  cohorts: {off_wt_cohorts},
}} as const;

export const GAME_UI_STATE_BUFFER_BYTES = {ui_size} as const;
export const GAME_UI_STATE_BUFFER_ALIGN = {ui_align} as const;
export const GAME_UI_STATE_BUFFER_BYTE_OFFSETS = {{
  slots: {off_ui_slots},
}} as const;
"#
    )
}
