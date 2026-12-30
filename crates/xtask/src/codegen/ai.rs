use core::mem::{align_of, offset_of, size_of};
use gerry_abi::*;

fn preset_ts(b: &AiBudgetConfig) -> String {
    let [p0, p1, p2, p3] = b.lod_period_ticks;
    format!(
        "{{ qualityTier: {}, losRaysPerTick: {}, aiThinkPerTick: {}, astarExpansionsPerTick: {}, navSliceCells: {}, avoidMaxNear: {}, avoidKCand: {}, maxAgents: {}, noiseEventsPerTick: {}, attackTokens: {}, lodFullRadiusM: {}, lodReducedRadiusM: {}, lodCrowdRadiusM: {}, lodPeriodTicks: [{p0}, {p1}, {p2}, {p3}], debugMask: {} }}",
        b.quality_tier,
        b.los_rays_per_tick,
        b.ai_think_per_tick,
        b.astar_expansions_per_tick,
        b.nav_slice_cells,
        b.avoid_max_near,
        b.avoid_k_cand,
        b.max_agents,
        b.noise_events_per_tick,
        b.attack_tokens,
        b.lod_full_radius_m,
        b.lod_reduced_radius_m,
        b.lod_crowd_radius_m,
        b.debug_mask,
    )
}

pub fn generate_ts() -> String {
    let cmd_payload = offset_of!(GameCommand, payload);
    let off_ai_pos = cmd_payload + offset_of!(AiPayload, pos);
    let off_ai_scalar = cmd_payload + offset_of!(AiPayload, scalar);
    let off_ai_arg0 = cmd_payload + offset_of!(AiPayload, arg0);
    let off_ai_arg1 = cmd_payload + offset_of!(AiPayload, arg1);

    let bc_size = size_of::<AiBudgetConfig>();
    let bc_align = align_of::<AiBudgetConfig>();
    let off_bc_tier = offset_of!(AiBudgetConfig, quality_tier);
    let off_bc_los = offset_of!(AiBudgetConfig, los_rays_per_tick);
    let off_bc_think = offset_of!(AiBudgetConfig, ai_think_per_tick);
    let off_bc_astar = offset_of!(AiBudgetConfig, astar_expansions_per_tick);
    let off_bc_slice = offset_of!(AiBudgetConfig, nav_slice_cells);
    let off_bc_near = offset_of!(AiBudgetConfig, avoid_max_near);
    let off_bc_kcand = offset_of!(AiBudgetConfig, avoid_k_cand);
    let off_bc_agents = offset_of!(AiBudgetConfig, max_agents);
    let off_bc_noise = offset_of!(AiBudgetConfig, noise_events_per_tick);
    let off_bc_tokens = offset_of!(AiBudgetConfig, attack_tokens);
    let off_bc_lod_full = offset_of!(AiBudgetConfig, lod_full_radius_m);
    let off_bc_lod_red = offset_of!(AiBudgetConfig, lod_reduced_radius_m);
    let off_bc_lod_crowd = offset_of!(AiBudgetConfig, lod_crowd_radius_m);
    let off_bc_lod_period = offset_of!(AiBudgetConfig, lod_period_ticks);
    let off_bc_debug = offset_of!(AiBudgetConfig, debug_mask);

    let st_size = size_of::<AiStats>();
    let st_align = align_of::<AiStats>();
    let off_st_agents = offset_of!(AiStats, active_agents);
    let off_st_targets = offset_of!(AiStats, targetable_entities);
    let off_st_thinks = offset_of!(AiStats, thinks_this_tick);
    let off_st_los = offset_of!(AiStats, los_rays_this_tick);
    let off_st_noise = offset_of!(AiStats, noise_events_this_tick);
    let off_st_astar = offset_of!(AiStats, astar_expansions_this_tick);
    let off_st_tokens = offset_of!(AiStats, attack_tokens_active);
    let off_st_tick = offset_of!(AiStats, tick);
    let off_st_lod = offset_of!(AiStats, lod_counts);
    let off_st_flight = offset_of!(AiStats, flight_record_cursor);
    let off_st_debug = offset_of!(AiStats, debug_primitives_written);
    let off_st_deferred = offset_of!(AiStats, thinks_deferred);

    let info_size = size_of::<AiInfo>();
    let info_align = align_of::<AiInfo>();
    let off_ai_magic = offset_of!(AiInfo, magic);
    let off_ai_ver = offset_of!(AiInfo, version);
    let off_ai_flags = offset_of!(AiInfo, flags);
    let off_ai_cap = offset_of!(AiInfo, agent_capacity);
    let off_ai_fac = offset_of!(AiInfo, faction_count);
    let off_ai_arch = offset_of!(AiInfo, archetype_count);
    let off_ai_dbg = offset_of!(AiInfo, debug_mask);
    let off_ai_flight_cap = offset_of!(AiInfo, flight_record_capacity);
    let off_ai_budget = offset_of!(AiInfo, budget);
    let off_ai_stats = offset_of!(AiInfo, stats);

    let prim_size = size_of::<DebugDrawPrimitive>();
    let prim_align = align_of::<DebugDrawPrimitive>();
    let off_pr_kind = offset_of!(DebugDrawPrimitive, kind);
    let off_pr_flags = offset_of!(DebugDrawPrimitive, flags);
    let off_pr_cat = offset_of!(DebugDrawPrimitive, category);
    let off_pr_color = offset_of!(DebugDrawPrimitive, color_rgba8);
    let off_pr_p0 = offset_of!(DebugDrawPrimitive, p0);
    let off_pr_p1 = offset_of!(DebugDrawPrimitive, p1);

    let dh_size = size_of::<DebugDrawBufferHeader>();
    let dh_align = align_of::<DebugDrawBufferHeader>();
    let off_dh_magic = offset_of!(DebugDrawBufferHeader, magic);
    let off_dh_ver = offset_of!(DebugDrawBufferHeader, version);
    let off_dh_cap = offset_of!(DebugDrawBufferHeader, capacity);
    let off_dh_cnt = offset_of!(DebugDrawBufferHeader, count);
    let off_dh_drop = offset_of!(DebugDrawBufferHeader, dropped);
    let off_dh_mask = offset_of!(DebugDrawBufferHeader, category_mask);
    let off_dh_epoch = offset_of!(DebugDrawBufferHeader, frame_epoch);
    let off_dh_tick = offset_of!(DebugDrawBufferHeader, tick);

    let db_size = size_of::<DebugDrawBuffer>();
    let db_align = align_of::<DebugDrawBuffer>();
    let off_db_prims = offset_of!(DebugDrawBuffer, prims);

    let fr_size = size_of::<AiFlightRecord>();
    let fr_align = align_of::<AiFlightRecord>();
    let off_fr_tick = offset_of!(AiFlightRecord, tick);
    let off_fr_entity = offset_of!(AiFlightRecord, entity);
    let off_fr_kind = offset_of!(AiFlightRecord, kind);
    let off_fr_brain = offset_of!(AiFlightRecord, brain_kind);
    let off_fr_from = offset_of!(AiFlightRecord, from_state);
    let off_fr_to = offset_of!(AiFlightRecord, to_state);
    let off_fr_target = offset_of!(AiFlightRecord, target);
    let off_fr_pos = offset_of!(AiFlightRecord, pos);
    let off_fr_value = offset_of!(AiFlightRecord, value);

    let preset_mobile = preset_ts(&AiBudgetConfig::mobile());
    let preset_balanced = preset_ts(&AiBudgetConfig::balanced());
    let preset_desktop = preset_ts(&AiBudgetConfig::desktop());
    let preset_ultra = preset_ts(&AiBudgetConfig::ultra());

    format!(
        r#"
// ============================================================================
// 10. AI DIRECTOR, BUDGET, TELEMETRY, DEBUG-DRAW & FLIGHT RECORDER ABI (`AiInfo`, `DebugDrawBuffer`)
// ============================================================================
export const AI_ABI_VERSION_MAJOR = {AI_ABI_VERSION_MAJOR} as const;
export const AI_ABI_VERSION_MINOR = {AI_ABI_VERSION_MINOR} as const;
export const AI_ABI_VERSION = 0x{AI_ABI_VERSION:08x} as const;
export const AI_INFO_MAGIC = 0x{AI_INFO_MAGIC:08x} as const;
export const AI_DEBUG_MAGIC = 0x{AI_DEBUG_MAGIC:08x} as const;

/** Deterministic device quality tiers (Mobile = Pixel 6 class, Ultra = Ryzen 9 7950X3D class). */
export const AiQualityTier = {{
  Auto: {AI_QUALITY_AUTO},
  Mobile: {AI_QUALITY_MOBILE},
  Balanced: {AI_QUALITY_BALANCED},
  Desktop: {AI_QUALITY_DESKTOP},
  Ultra: {AI_QUALITY_ULTRA},
}} as const;

export const AI_MAX_FACTIONS = {AI_MAX_FACTIONS} as const;
export const AI_MAX_ARCHETYPES = {AI_MAX_ARCHETYPES} as const;
export const AI_MAX_AGENTS = {AI_MAX_AGENTS} as const;
export const AI_AVOID_MAX_NEAR_CAP = {AI_AVOID_MAX_NEAR_CAP} as const;
export const AI_AVOID_K_CAND_CAP = {AI_AVOID_K_CAND_CAP} as const;
export const AI_NAV_SLICE_CELLS_MIN = {AI_NAV_SLICE_CELLS_MIN} as const;
export const AI_NAV_SLICE_CELLS_MAX = {AI_NAV_SLICE_CELLS_MAX} as const;
export const AI_LOD_TIER_COUNT = {AI_LOD_TIER_COUNT} as const;
export const AI_LOD_AUTO = 0x{AI_LOD_AUTO:04x} as const;
export const AI_FLIGHT_RECORD_CAPACITY = {AI_FLIGHT_RECORD_CAPACITY} as const;
export const DEBUG_DRAW_MAX_PRIMITIVES = {DEBUG_DRAW_MAX_PRIMITIVES} as const;

export const AiBrainKind = {{
  None: {AI_BRAIN_NONE},
  CrowdFsm: {AI_BRAIN_CROWD_FSM},
  Fsm: {AI_BRAIN_FSM},
  Utility: {AI_BRAIN_UTILITY},
  BehaviorTree: {AI_BRAIN_BEHAVIOR_TREE},
}} as const;

export const AiLodTier = {{
  Full: {AI_LOD_FULL},
  Reduced: {AI_LOD_REDUCED},
  Crowd: {AI_LOD_CROWD},
  Dormant: {AI_LOD_DORMANT},
}} as const;

export const AiRelation = {{
  Neutral: {AI_RELATION_NEUTRAL},
  Hostile: {AI_RELATION_HOSTILE},
  Friendly: {AI_RELATION_FRIENDLY},
}} as const;

export const AiTacticalQueryKind = {{
  Cover: {AI_TACTICAL_QUERY_COVER},
  Flank: {AI_TACTICAL_QUERY_FLANK},
  Retreat: {AI_TACTICAL_QUERY_RETREAT},
  Ambush: {AI_TACTICAL_QUERY_AMBUSH},
}} as const;

export const AiRole = {{
  Auto: {AI_ROLE_AUTO},
  Vanguard: {AI_ROLE_VANGUARD},
  Flanker: {AI_ROLE_FLANKER},
  Suppressor: {AI_ROLE_SUPPRESSOR},
  Scout: {AI_ROLE_SCOUT},
  Guard: {AI_ROLE_GUARD},
}} as const;
export const AI_ROLE_COUNT = {AI_ROLE_COUNT} as const;
export const AI_NO_TILED_GOAL = {AI_NO_TILED_GOAL} as const;

export const AiDefField = {{
  BrainKind: {AI_DEF_FIELD_BRAIN_KIND},
  MoveSpeed: {AI_DEF_FIELD_MOVE_SPEED},
  SightRange: {AI_DEF_FIELD_SIGHT_RANGE},
  SightFovCos: {AI_DEF_FIELD_SIGHT_FOV_COS},
  HearingRange: {AI_DEF_FIELD_HEARING_RANGE},
  AttackRange: {AI_DEF_FIELD_ATTACK_RANGE},
  AttackCooldownTicks: {AI_DEF_FIELD_ATTACK_COOLDOWN_TICKS},
  MaxHp: {AI_DEF_FIELD_MAX_HP},
  PreferredRange: {AI_DEF_FIELD_PREFERRED_RANGE},
  Flags: {AI_DEF_FIELD_FLAGS},
  AttackTokenCost: {AI_DEF_FIELD_ATTACK_TOKEN_COST},
  StrafeWeight: {AI_DEF_FIELD_STRAFE_WEIGHT},
  SeparationRadius: {AI_DEF_FIELD_SEPARATION_RADIUS},
  TacticalCooldownTicks: {AI_DEF_FIELD_TACTICAL_COOLDOWN_TICKS},
  ForgetTtlTicks: {AI_DEF_FIELD_FORGET_TTL_TICKS},
}} as const;
export const AI_DEF_FIELD_COUNT = {AI_DEF_FIELD_COUNT} as const;

/** `GAME_OP_AI_CONFIGURE` `aux16` budget word indices (`AiBudgetConfig` u32 words). */
export const AiBudgetWord = {{
  QualityTier: {AI_BUDGET_WORD_QUALITY_TIER},
  LosRaysPerTick: {AI_BUDGET_WORD_LOS_RAYS_PER_TICK},
  AiThinkPerTick: {AI_BUDGET_WORD_AI_THINK_PER_TICK},
  AstarExpansionsPerTick: {AI_BUDGET_WORD_ASTAR_EXPANSIONS_PER_TICK},
  NavSliceCells: {AI_BUDGET_WORD_NAV_SLICE_CELLS},
  AvoidMaxNear: {AI_BUDGET_WORD_AVOID_MAX_NEAR},
  AvoidKCand: {AI_BUDGET_WORD_AVOID_K_CAND},
  MaxAgents: {AI_BUDGET_WORD_MAX_AGENTS},
  NoiseEventsPerTick: {AI_BUDGET_WORD_NOISE_EVENTS_PER_TICK},
  AttackTokens: {AI_BUDGET_WORD_ATTACK_TOKENS},
  LodFullRadiusM: {AI_BUDGET_WORD_LOD_FULL_RADIUS_M},
  LodReducedRadiusM: {AI_BUDGET_WORD_LOD_REDUCED_RADIUS_M},
  LodCrowdRadiusM: {AI_BUDGET_WORD_LOD_CROWD_RADIUS_M},
  LodPeriodTicks: {AI_BUDGET_WORD_LOD_PERIOD_TICKS},
  DebugMask: {AI_BUDGET_WORD_DEBUG_MASK},
}} as const;
export const AI_BUDGET_WORD_COUNT = {AI_BUDGET_WORD_COUNT} as const;
export const AI_CONFIGURE_APPLY_PRESET = 0x{AI_CONFIGURE_APPLY_PRESET:04x} as const;

export const AI_AGENT_WORD_BRAIN_SHIFT = {AI_AGENT_WORD_BRAIN_SHIFT} as const;
export const AI_AGENT_WORD_FACTION_SHIFT = {AI_AGENT_WORD_FACTION_SHIFT} as const;
export const AI_AGENT_WORD_LOD_SHIFT = {AI_AGENT_WORD_LOD_SHIFT} as const;
export const AI_AGENT_WORD_FLAGS_SHIFT = {AI_AGENT_WORD_FLAGS_SHIFT} as const;
export const AI_AGENT_FLAG_TARGETABLE = 0x{AI_AGENT_FLAG_TARGETABLE:02x} as const;
export const AI_AGENT_FLAG_NAV = 0x{AI_AGENT_FLAG_NAV:02x} as const;
export const AI_AGENT_FLAG_USES_ATTACK_TOKENS = 0x{AI_AGENT_FLAG_USES_ATTACK_TOKENS:02x} as const;
export const AI_AGENT_FLAG_ALERTS_SQUAD = 0x{AI_AGENT_FLAG_ALERTS_SQUAD:02x} as const;

/** Packs the `GAME_OP_AI_AGENT_SET` `arg0` agent word (mirrors Rust `pack_ai_agent_word`). */
export function packAiAgentWord(brain: number, faction: number, lod: number, flags: number): number {{
  return (
    (((brain & 0xff) << AI_AGENT_WORD_BRAIN_SHIFT) |
      ((faction & 0x3f) << AI_AGENT_WORD_FACTION_SHIFT) |
      ((lod & 0xff) << AI_AGENT_WORD_LOD_SHIFT) |
      ((flags & 0xff) << AI_AGENT_WORD_FLAGS_SHIFT)) >>>
    0
  );
}}

export const AI_AGENT_EXT_TILED_GOAL_SHIFT = {AI_AGENT_EXT_TILED_GOAL_SHIFT} as const;
export const AI_AGENT_EXT_ROLE_SHIFT = {AI_AGENT_EXT_ROLE_SHIFT} as const;
export const AI_AGENT_EXT_BT_TREE_SHIFT = {AI_AGENT_EXT_BT_TREE_SHIFT} as const;
export const AI_AGENT_EXT_BIAS_SHIFT = {AI_AGENT_EXT_BIAS_SHIFT} as const;
export const AI_AGENT_EXT_NAV_SLOT_SHIFT = {AI_AGENT_EXT_NAV_SLOT_SHIFT} as const;

export const AI_TUNE_FLAG_TILED_GOAL = 0x{AI_TUNE_FLAG_TILED_GOAL:04x} as const;
export const AI_TUNE_FLAG_ROLE = 0x{AI_TUNE_FLAG_ROLE:04x} as const;
export const AI_TUNE_FLAG_BT_TREE = 0x{AI_TUNE_FLAG_BT_TREE:04x} as const;
export const AI_TUNE_FLAG_NAV_SLOT = 0x{AI_TUNE_FLAG_NAV_SLOT:04x} as const;
export const AI_TUNE_FLAG_PERSONALITY = 0x{AI_TUNE_FLAG_PERSONALITY:04x} as const;
export const AI_TUNE_FLAG_ORCA_HORIZON = 0x{AI_TUNE_FLAG_ORCA_HORIZON:04x} as const;

export const AiInfluenceLayer = {{
  Danger: {AI_INFLUENCE_LAYER_DANGER},
  Threat: {AI_INFLUENCE_LAYER_THREAT},
  Ally: {AI_INFLUENCE_LAYER_ALLY},
}} as const;

/** Packs optional `GAME_OP_AI_AGENT_SET` `arg1` / `GAME_OP_AI_TUNE_AGENT` `arg0` extended word. */
export function packAiAgentExtWord(
  tiledGoalPlus1: number,
  role: number,
  btTreeId: number,
  personalityBias: number,
  navSlotPlus1 = 0,
): number {{
  return (
    (((tiledGoalPlus1 & 0x3f) << AI_AGENT_EXT_TILED_GOAL_SHIFT) |
      ((role & 0x07) << AI_AGENT_EXT_ROLE_SHIFT) |
      ((btTreeId & 0x07) << AI_AGENT_EXT_BT_TREE_SHIFT) |
      ((personalityBias & 0x0f) << AI_AGENT_EXT_BIAS_SHIFT) |
      ((navSlotPlus1 & 0x07) << AI_AGENT_EXT_NAV_SLOT_SHIFT)) >>>
    0
  );
}}

export const AI_INFO_FLAG_ENABLED = 0x{AI_INFO_FLAG_ENABLED:08x} as const;
export const AI_INFO_FLAG_DEBUG_DRAW = 0x{AI_INFO_FLAG_DEBUG_DRAW:08x} as const;
export const AI_INFO_FLAG_FLIGHT_RECORDER = 0x{AI_INFO_FLAG_FLIGHT_RECORDER:08x} as const;
export const AI_INFO_FLAG_BUDGET_SATURATED = 0x{AI_INFO_FLAG_BUDGET_SATURATED:08x} as const;

export const DEBUG_MASK_NONE = 0x{DEBUG_MASK_NONE:08x} as const;
export const DEBUG_MASK_PERCEPTION = 0x{DEBUG_MASK_PERCEPTION:08x} as const;
export const DEBUG_MASK_LOS = 0x{DEBUG_MASK_LOS:08x} as const;
export const DEBUG_MASK_NAV_PATH = 0x{DEBUG_MASK_NAV_PATH:08x} as const;
export const DEBUG_MASK_FLOW_FIELD = 0x{DEBUG_MASK_FLOW_FIELD:08x} as const;
export const DEBUG_MASK_AVOIDANCE = 0x{DEBUG_MASK_AVOIDANCE:08x} as const;
export const DEBUG_MASK_TARGETS = 0x{DEBUG_MASK_TARGETS:08x} as const;
export const DEBUG_MASK_BRAIN_STATE = 0x{DEBUG_MASK_BRAIN_STATE:08x} as const;
export const DEBUG_MASK_NOISE = 0x{DEBUG_MASK_NOISE:08x} as const;
export const DEBUG_MASK_TACTICAL = 0x{DEBUG_MASK_TACTICAL:08x} as const;
export const DEBUG_MASK_LOD = 0x{DEBUG_MASK_LOD:08x} as const;
export const DEBUG_MASK_ATTACK_TOKENS = 0x{DEBUG_MASK_ATTACK_TOKENS:08x} as const;
export const DEBUG_MASK_ALL = 0x{DEBUG_MASK_ALL:08x} as const;

export const DebugPrimitiveKind = {{
  None: {DEBUG_PRIM_NONE},
  Line: {DEBUG_PRIM_LINE},
  Sphere: {DEBUG_PRIM_SPHERE},
  Aabb: {DEBUG_PRIM_AABB},
  Arrow: {DEBUG_PRIM_ARROW},
  Point: {DEBUG_PRIM_POINT},
  Circle: {DEBUG_PRIM_CIRCLE},
}} as const;
export const DEBUG_PRIM_FLAG_NO_DEPTH = 0x{DEBUG_PRIM_FLAG_NO_DEPTH:02x} as const;
export const DEBUG_PRIM_FLAG_PERSIST = 0x{DEBUG_PRIM_FLAG_PERSIST:02x} as const;

export const AiFlightRecordKind = {{
  None: {AI_FLIGHT_NONE},
  StateChange: {AI_FLIGHT_STATE_CHANGE},
  TargetAcquired: {AI_FLIGHT_TARGET_ACQUIRED},
  TargetLost: {AI_FLIGHT_TARGET_LOST},
  Attack: {AI_FLIGHT_ATTACK},
  Damaged: {AI_FLIGHT_DAMAGED},
  Noise: {AI_FLIGHT_NOISE},
  BudgetDeferred: {AI_FLIGHT_BUDGET_DEFERRED},
  Tactical: {AI_FLIGHT_TACTICAL},
}} as const;

/** `GameCommand` byte offsets of payload arm G (`AiPayload`, opcodes `136..=159`). */
export const AI_COMMAND_BYTE_OFFSETS = {{
  pos: {off_ai_pos},
  scalar: {off_ai_scalar},
  arg0: {off_ai_arg0},
  arg1: {off_ai_arg1},
}} as const;

export const AI_BUDGET_CONFIG_BYTES = {bc_size} as const;
export const AI_BUDGET_CONFIG_ALIGN = {bc_align} as const;
export const AI_BUDGET_CONFIG_BYTE_OFFSETS = {{
  qualityTier: {off_bc_tier},
  losRaysPerTick: {off_bc_los},
  aiThinkPerTick: {off_bc_think},
  astarExpansionsPerTick: {off_bc_astar},
  navSliceCells: {off_bc_slice},
  avoidMaxNear: {off_bc_near},
  avoidKCand: {off_bc_kcand},
  maxAgents: {off_bc_agents},
  noiseEventsPerTick: {off_bc_noise},
  attackTokens: {off_bc_tokens},
  lodFullRadiusM: {off_bc_lod_full},
  lodReducedRadiusM: {off_bc_lod_red},
  lodCrowdRadiusM: {off_bc_lod_crowd},
  lodPeriodTicks: {off_bc_lod_period},
  debugMask: {off_bc_debug},
}} as const;

/** Deterministic integer work-unit presets generated from Rust `AiBudgetConfig::{{mobile,balanced,desktop,ultra}}()`. */
export const AI_BUDGET_PRESETS = {{
  Mobile: {preset_mobile},
  Balanced: {preset_balanced},
  Desktop: {preset_desktop},
  Ultra: {preset_ultra},
}} as const;

export const AI_STATS_BYTES = {st_size} as const;
export const AI_STATS_ALIGN = {st_align} as const;
export const AI_STATS_BYTE_OFFSETS = {{
  activeAgents: {off_st_agents},
  targetableEntities: {off_st_targets},
  thinksThisTick: {off_st_thinks},
  losRaysThisTick: {off_st_los},
  noiseEventsThisTick: {off_st_noise},
  astarExpansionsThisTick: {off_st_astar},
  attackTokensActive: {off_st_tokens},
  tick: {off_st_tick},
  lodCounts: {off_st_lod},
  flightRecordCursor: {off_st_flight},
  debugPrimitivesWritten: {off_st_debug},
  thinksDeferred: {off_st_deferred},
}} as const;

export const AI_INFO_BYTES = {info_size} as const;
export const AI_INFO_ALIGN = {info_align} as const;
export const AI_INFO_BYTE_OFFSETS = {{
  magic: {off_ai_magic},
  version: {off_ai_ver},
  flags: {off_ai_flags},
  agentCapacity: {off_ai_cap},
  factionCount: {off_ai_fac},
  archetypeCount: {off_ai_arch},
  debugMask: {off_ai_dbg},
  flightRecordCapacity: {off_ai_flight_cap},
  budget: {off_ai_budget},
  stats: {off_ai_stats},
}} as const;

export const DEBUG_DRAW_PRIMITIVE_BYTES = {prim_size} as const;
export const DEBUG_DRAW_PRIMITIVE_ALIGN = {prim_align} as const;
export const DEBUG_DRAW_PRIMITIVE_BYTE_OFFSETS = {{
  kind: {off_pr_kind},
  flags: {off_pr_flags},
  category: {off_pr_cat},
  colorRgba8: {off_pr_color},
  p0: {off_pr_p0},
  p1: {off_pr_p1},
}} as const;

export const DEBUG_DRAW_BUFFER_HEADER_BYTES = {dh_size} as const;
export const DEBUG_DRAW_BUFFER_HEADER_ALIGN = {dh_align} as const;
export const DEBUG_DRAW_BUFFER_HEADER_BYTE_OFFSETS = {{
  magic: {off_dh_magic},
  version: {off_dh_ver},
  capacity: {off_dh_cap},
  count: {off_dh_cnt},
  dropped: {off_dh_drop},
  categoryMask: {off_dh_mask},
  frameEpoch: {off_dh_epoch},
  tick: {off_dh_tick},
}} as const;

export const DEBUG_DRAW_BUFFER_BYTES = {db_size} as const;
export const DEBUG_DRAW_BUFFER_ALIGN = {db_align} as const;
export const DEBUG_DRAW_BUFFER_BYTE_OFFSETS = {{
  header: 0,
  prims: {off_db_prims},
}} as const;

export const AI_FLIGHT_RECORD_BYTES = {fr_size} as const;
export const AI_FLIGHT_RECORD_ALIGN = {fr_align} as const;
export const AI_FLIGHT_RECORD_BYTE_OFFSETS = {{
  tick: {off_fr_tick},
  entity: {off_fr_entity},
  kind: {off_fr_kind},
  brainKind: {off_fr_brain},
  fromState: {off_fr_from},
  toState: {off_fr_to},
  target: {off_fr_target},
  pos: {off_fr_pos},
  value: {off_fr_value},
}} as const;
"#
    )
}
