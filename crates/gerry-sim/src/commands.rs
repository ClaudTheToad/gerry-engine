//! Zero-Allocation Gameplay Command Ring Drain & Simulation Event Emission (`commands.rs`).

use crate::acoustics::{AcousticScheduler, EndedVoiceEvent};
use crate::ai::AiWorld;
use crate::anim::{
    push_game_event_opt, AnimWorld, ANIM_FLAG_EMIT_EVENTS, ANIM_FLAG_FX_ONLY, ANIM_FLAG_HERO,
    ANIM_FLAG_LOOP, ANIM_FLAG_PLAYING,
};
use crate::aosoa::{AoSoAWorld, WORLD_MAX_ENTITIES};
use crate::entities::EntityRegistry;
use crate::hierarchy::TransformHierarchy;
use crate::nav::grid::{NavGridDesc, NAV_DEFAULT_INFLATE_M, NAV_MASK_DEFAULT};
use crate::nav::{NavCommand, NavWorld};
use crate::physics::{PhysicsBackend, PhysicsCollisionEvent};
#[cfg(feature = "vertical-slice")]
use crate::slice::SliceWorld;
use crate::world_sim::{alloc_default_polish_world, PlayerCameraState};
use gerry_abi::{
    AiBudgetConfig, AudioCommandPacket, DynamicShapeSpec, GameCommandBuffer, GameEvent,
    GameEventBuffer, AI_AGENT_FLAG_NAV, AI_AGENT_FLAG_TARGETABLE, AI_BRAIN_NONE, AI_LOD_AUTO,
    AUDIO_WASM_INBOX_CAPACITY, COHORT_AI_ARCHETYPE_MASK, COHORT_AI_ARCHETYPE_SHIFT,
    COHORT_AI_BRAIN_MASK, COHORT_AI_BRAIN_SHIFT, COHORT_AI_FACTION_MASK, COHORT_AI_FACTION_SHIFT,
    COHORT_AI_FLAG_ENABLED, COHORT_AI_FLAG_NAV, COHORT_AI_FLAG_TARGETABLE, COHORT_AI_LOD_MASK,
    COHORT_AI_LOD_SHIFT, DEBUG_MASK_ALL, DYNAMIC_SHAPE_CAPSULE, DYNAMIC_SHAPE_CYLINDER,
    DYNAMIC_SHAPE_SPHERE, GAME_CMD_CAPACITY, GAME_CMD_MAGIC, GAME_EVENT_CAPACITY,
    GAME_EVENT_COLLISION_START, GAME_EVENT_COLLISION_STOP, GAME_EVENT_MAGIC,
    GAME_EVENT_SPAWN_FAILED, GAME_EVENT_VOICE_ENDED, GAME_MAX_COHORTS, GAME_MAX_DYNAMIC_SHAPES,
    GAME_NONE_ENTITY, GAME_OP_AI_CONFIGURE, GAME_OP_AI_INFLUENCE_STAMP, GAME_OP_AI_SET_DEBUG_MASK,
    GAME_OP_APPLY_IMPULSE, GAME_OP_CHAR_CREATE, GAME_OP_CHAR_MOVE, GAME_OP_CHAR_REMOVE,
    GAME_OP_DESPAWN, GAME_OP_JOINT_CREATE, GAME_OP_JOINT_REMOVE, GAME_OP_JOINT_SET_MOTOR,
    GAME_OP_NAV_ASSIGN, GAME_OP_NAV_CONFIGURE, GAME_OP_NAV_GOAL_ADD, GAME_OP_NAV_RELEASE,
    GAME_OP_NAV_SET_AVOIDANCE, GAME_OP_NAV_SET_GOAL, GAME_OP_NAV_SET_TILED_GOAL,
    GAME_OP_NAV_STAMP_CIRCLE, GAME_OP_NAV_UNSTAMP, GAME_OP_NOP, GAME_OP_PLAY_SOUND_3D,
    GAME_OP_POLISH_LOCK_CULL, GAME_OP_POLISH_SET_BUCKET_LOD_SPEC, GAME_OP_POLISH_SET_CULL_POLICY,
    GAME_OP_POLISH_SET_GOVERNOR_CFG, GAME_OP_RANGE_POLISH_MAX, GAME_OP_RANGE_POLISH_MIN,
    GAME_OP_SCENE_GROUP_SET, GAME_OP_SET_ANG_VEL, GAME_OP_SET_BODY_CONFIG, GAME_OP_SET_CAMERA_MODE,
    GAME_OP_SET_CAMERA_POSE, GAME_OP_SET_ENTITY_FLAGS, GAME_OP_SET_GRAVITY, GAME_OP_SET_LIN_VEL,
    GAME_OP_SET_LOCAL_POSE, GAME_OP_SET_PARENT, GAME_OP_SLICE_BREACH_DOOR, GAME_OP_SLICE_RESTART,
    GAME_OP_SPAWN_BODY, GAME_OP_SPAWN_LIGHT, GAME_OP_STOP_VOICE, GAME_OP_TELEPORT,
    GERRY_ABI_VERSION, POLISH_CULL_POLICY_FLAG_FORCE_EVAL, POLISH_CULL_POLICY_FLAG_PER_ENTITY_LOD,
    POLISH_CULL_POLICY_FLAG_SUBPIXEL, POLISH_GOVERNOR_CFG_FLAG_DETERMINISTIC_LOCK,
    POLISH_MAX_BUCKET_SPECS, POLISH_Q8_ONE, SPAWN_FLAG_COLLISION_EVENTS, SPAWN_FLAG_RENDERABLE,
    SPAWN_FLAG_SLEEPING, SPAWN_FLAG_TIER_B, WORLD_FLAG_BUILTIN_PLAYER,
};
use gerry_polish::{BucketLodSpec, GovernorConfig, GovernorMode, PolishWorld};
use glam::{Quat, Vec3};

/// Custom gameplay command opcode (`14`, inside `0..=63` API domain) setting an entity's VAT clip.
pub const GAME_OP_SET_ANIM_CLIP: u8 = 14;
/// Extended entity flag (`SetEntityFlags` bit 4) promoting an entity to `mask_lod_crowd`.
pub const ENTITY_FLAG_EXT_LOD_CROWD: u32 = 1 << 4;
/// Extended entity flag (`SetEntityFlags` bit 5) marking an entity hero-eligible for `RenderHeroTable`.
pub const ENTITY_FLAG_EXT_HERO: u32 = 1 << 5;

/// Outcome of draining and validating [`GameCommandBuffer`] on tick ingress.
#[derive(Copy, Clone, Debug, Default, Eq, PartialEq)]
pub(crate) struct CommandDrainOutcome {
    pub applied: u32,
    pub dropped: u32,
    pub invalid_header: bool,
}

#[inline]
fn decode_snorm16_quat(q16: [i16; 4]) -> [f32; 4] {
    let raw = [
        (q16[0] as f32) * (1.0 / 32767.0),
        (q16[1] as f32) * (1.0 / 32767.0),
        (q16[2] as f32) * (1.0 / 32767.0),
        (q16[3] as f32) * (1.0 / 32767.0),
    ];
    let len_sq = raw[0] * raw[0] + raw[1] * raw[1] + raw[2] * raw[2] + raw[3] * raw[3];
    if !len_sq.is_finite() || len_sq <= 1.0e-12 {
        return [0.0, 0.0, 0.0, 1.0];
    }
    let inv = 1.0 / len_sq.sqrt();
    [raw[0] * inv, raw[1] * inv, raw[2] * inv, raw[3] * inv]
}

#[inline]
fn bounding_radius_for_shape(spec: &DynamicShapeSpec) -> f32 {
    let h = spec.half_extents;
    let raw = match spec.kind {
        DYNAMIC_SHAPE_SPHERE => h[0],
        DYNAMIC_SHAPE_CAPSULE => h[0] + h[1],
        DYNAMIC_SHAPE_CYLINDER => (h[0] * h[0] + h[1] * h[1]).sqrt(),
        _ => (h[0] * h[0] + h[1] * h[1] + h[2] * h[2]).sqrt(),
    };
    if raw.is_finite() && raw > 0.1 {
        raw
    } else {
        0.5
    }
}

/// Registers default AI agent/targetability on spawn when the entity's cohort carries a
/// non-zero `CohortArchetype::_reserved` AI configuration word.
#[inline]
fn apply_cohort_ai_on_spawn(
    ai: &mut Option<Box<AiWorld>>,
    ai_budget: AiBudgetConfig,
    seed: u32,
    cohort_ai_words: &[u32; GAME_MAX_COHORTS],
    cohort_bucket: u8,
    entity_idx: u32,
    pos: [f32; 3],
) {
    let idx = cohort_bucket as usize;
    if idx >= GAME_MAX_COHORTS {
        return;
    }
    let w = cohort_ai_words[idx];
    if w == 0 {
        return;
    }
    let faction = ((w & COHORT_AI_FACTION_MASK) >> COHORT_AI_FACTION_SHIFT) as u8;
    if (w & COHORT_AI_FLAG_ENABLED) != 0 {
        let ai_world = ai.get_or_insert_with(|| AiWorld::boxed_with_budget(ai_budget, seed));
        let mut agent_flags = 0u8;
        if (w & COHORT_AI_FLAG_TARGETABLE) != 0 {
            agent_flags |= AI_AGENT_FLAG_TARGETABLE;
        }
        if (w & COHORT_AI_FLAG_NAV) != 0 {
            agent_flags |= AI_AGENT_FLAG_NAV;
        }
        let brain = ((w & COHORT_AI_BRAIN_MASK) >> COHORT_AI_BRAIN_SHIFT) as u8;
        let arch = ((w & COHORT_AI_ARCHETYPE_MASK) >> COHORT_AI_ARCHETYPE_SHIFT) as u8;
        let lod = ((w & COHORT_AI_LOD_MASK) >> COHORT_AI_LOD_SHIFT) as u8;
        let lod_or_auto = if lod < 4 { lod as u16 } else { AI_LOD_AUTO };
        ai_world.set_agent(
            entity_idx,
            arch,
            if brain == AI_BRAIN_NONE {
                None
            } else {
                Some(brain)
            },
            faction,
            lod_or_auto,
            agent_flags,
            pos,
            0.0,
        );
    } else if (w & COHORT_AI_FLAG_TARGETABLE) != 0 {
        let ai_world = ai.get_or_insert_with(|| AiWorld::boxed_with_budget(ai_budget, seed));
        ai_world
            .factions
            .mark_targetable(entity_idx, faction, true, 1.0);
    }
}

/// Initializes a fresh frame event buffer header once at the start of `sim_step_frame`.
#[inline]
pub fn reset_event_buffer_frame(events: &mut GameEventBuffer, frame_epoch: u32) {
    events.header.magic = GAME_EVENT_MAGIC;
    events.header.abi_version = GERRY_ABI_VERSION;
    events.header.capacity = GAME_EVENT_CAPACITY as u32;
    events.header.count = 0;
    events.header.dropped = 0;
    events.header.frame_epoch = frame_epoch;
}

/// Drains `cmd_buf` in deterministic ring order and applies every command to simulation subsystems.
#[allow(clippy::too_many_arguments)]
pub fn drain_and_apply_commands<B: PhysicsBackend>(
    cmd_buf: &mut GameCommandBuffer,
    events: &mut GameEventBuffer,
    entities: Option<&mut EntityRegistry>,
    aosoa: &mut AoSoAWorld,
    physics: &mut B,
    acoustics: &mut AcousticScheduler,
    nav: &mut Option<Box<NavWorld>>,
    ai: &mut Option<Box<AiWorld>>,
    ai_budget: AiBudgetConfig,
    seed: u32,
    cohort_ai_words: &[u32; GAME_MAX_COHORTS],
    anim: Option<&mut AnimWorld>,
    hierarchy: &mut Option<Box<TransformHierarchy>>,
    #[cfg(feature = "vertical-slice")] slice: Option<&mut SliceWorld>,
    camera: &mut PlayerCameraState,
    world_flags: &mut u32,
    shape_specs: &[DynamicShapeSpec; GAME_MAX_DYNAMIC_SHAPES],
    shape_count: usize,
    outbox: &mut [AudioCommandPacket; AUDIO_WASM_INBOX_CAPACITY],
    tick: u32,
    pending_slice_restart: &mut bool,
) -> u32 {
    let mut no_polish: Option<Box<PolishWorld>> = None;
    let mut no_lock: Option<(Vec3, Quat)> = None;
    let mut dbg_mask = ai.as_ref().map_or(0, |a| a.budget.debug_mask);
    drain_and_apply_commands_with_polish(
        cmd_buf,
        Some(events),
        entities,
        aosoa,
        physics,
        acoustics,
        nav,
        ai,
        ai_budget,
        seed,
        cohort_ai_words,
        anim,
        hierarchy,
        &mut no_polish,
        &mut no_lock,
        &mut dbg_mask,
        #[cfg(feature = "vertical-slice")]
        slice,
        camera,
        world_flags,
        shape_specs,
        shape_count,
        outbox,
        tick,
        pending_slice_restart,
    )
    .applied
}

/// Drains `cmd_buf` in deterministic ring order, including on-demand `gerry-polish` commands.
#[allow(clippy::too_many_arguments)]
pub(crate) fn drain_and_apply_commands_with_polish<B: PhysicsBackend>(
    cmd_buf: &mut GameCommandBuffer,
    mut events: Option<&mut GameEventBuffer>,
    entities: Option<&mut EntityRegistry>,
    aosoa: &mut AoSoAWorld,
    physics: &mut B,
    acoustics: &mut AcousticScheduler,
    nav: &mut Option<Box<NavWorld>>,
    ai: &mut Option<Box<AiWorld>>,
    ai_budget: AiBudgetConfig,
    seed: u32,
    cohort_ai_words: &[u32; GAME_MAX_COHORTS],
    anim: Option<&mut AnimWorld>,
    hierarchy: &mut Option<Box<TransformHierarchy>>,
    polish: &mut Option<Box<PolishWorld>>,
    locked_cull_pose: &mut Option<(Vec3, Quat)>,
    debug_draw_mask: &mut u32,
    #[cfg(feature = "vertical-slice")] slice: Option<&mut SliceWorld>,
    camera: &mut PlayerCameraState,
    world_flags: &mut u32,
    shape_specs: &[DynamicShapeSpec; GAME_MAX_DYNAMIC_SHAPES],
    shape_count: usize,
    outbox: &mut [AudioCommandPacket; AUDIO_WASM_INBOX_CAPACITY],
    tick: u32,
    pending_slice_restart: &mut bool,
) -> CommandDrainOutcome {
    // Allow pristine zeroed rings (`count == 0`, zero magic/version) to initialize lazily;
    // reject any corrupt header or mismatched `abi_version != GERRY_ABI_VERSION` on ingress.
    if cmd_buf.header.magic == 0 && cmd_buf.header.abi_version == 0 && cmd_buf.header.count == 0 {
        cmd_buf.header.magic = GAME_CMD_MAGIC;
        cmd_buf.header.abi_version = GERRY_ABI_VERSION;
        cmd_buf.header.capacity = GAME_CMD_CAPACITY as u32;
        cmd_buf.header.count = 0;
        return CommandDrainOutcome::default();
    }
    if cmd_buf.header.magic != GAME_CMD_MAGIC || cmd_buf.header.abi_version != GERRY_ABI_VERSION {
        let cap = (cmd_buf.header.capacity as usize).min(GAME_CMD_CAPACITY);
        let dropped = (cmd_buf.header.count as usize).min(cap) as u32;
        cmd_buf.header.magic = GAME_CMD_MAGIC;
        cmd_buf.header.abi_version = GERRY_ABI_VERSION;
        cmd_buf.header.capacity = GAME_CMD_CAPACITY as u32;
        cmd_buf.header.count = 0;
        return CommandDrainOutcome {
            applied: 0,
            dropped,
            invalid_header: true,
        };
    }

    let cap = (cmd_buf.header.capacity as usize).min(GAME_CMD_CAPACITY);
    let count = (cmd_buf.header.count as usize).min(cap);
    if count == 0 {
        cmd_buf.header.count = 0;
        return CommandDrainOutcome::default();
    }

    let mut applied = 0u32;
    let mut entities_opt = entities;
    let mut anim_opt = anim;
    #[cfg(feature = "vertical-slice")]
    let mut slice_opt = slice;

    for &cmd in &cmd_buf.slots[..count] {
        applied += 1;

        match cmd.opcode {
            GAME_OP_NOP => {}

            GAME_OP_SPAWN_BODY => {
                // SAFETY: `SpawnPayload` is `Pod` union arm covering bytes `8..32`.
                let sp = unsafe { cmd.payload.spawn };
                let shape_id = cmd.aux16;
                let Some(reg) = entities_opt.as_deref_mut() else {
                    push_game_event_opt(
                        events.as_deref_mut(),
                        GameEvent {
                            kind: GAME_EVENT_SPAWN_FAILED,
                            flags: 0,
                            aux16: shape_id,
                            a: cmd.target,
                            b: shape_id as u32,
                            pos: sp.pos,
                            magnitude: 0.0,
                            tick,
                        },
                    );
                    continue;
                };
                let Some(entity_idx) = reg.index_of_live(cmd.target) else {
                    push_game_event_opt(
                        events.as_deref_mut(),
                        GameEvent {
                            kind: GAME_EVENT_SPAWN_FAILED,
                            flags: 1,
                            aux16: shape_id,
                            a: cmd.target,
                            b: shape_id as u32,
                            pos: sp.pos,
                            magnitude: 0.0,
                            tick,
                        },
                    );
                    continue;
                };
                if (shape_id as usize) >= shape_count
                    || (shape_id as usize) >= GAME_MAX_DYNAMIC_SHAPES
                {
                    reg.free_with_subsystems(
                        cmd.target,
                        aosoa,
                        physics,
                        nav.as_deref_mut(),
                        ai.as_deref_mut(),
                        hierarchy.as_deref_mut(),
                    );
                    push_game_event_opt(
                        events.as_deref_mut(),
                        GameEvent {
                            kind: GAME_EVENT_SPAWN_FAILED,
                            flags: 2,
                            aux16: shape_id,
                            a: cmd.target,
                            b: shape_id as u32,
                            pos: sp.pos,
                            magnitude: 0.0,
                            tick,
                        },
                    );
                    continue;
                }
                let Some(pool_slot) = reg.alloc_body_slot(entity_idx) else {
                    reg.free_with_subsystems(
                        cmd.target,
                        aosoa,
                        physics,
                        nav.as_deref_mut(),
                        ai.as_deref_mut(),
                        hierarchy.as_deref_mut(),
                    );
                    push_game_event_opt(
                        events.as_deref_mut(),
                        GameEvent {
                            kind: GAME_EVENT_SPAWN_FAILED,
                            flags: 3,
                            aux16: shape_id,
                            a: cmd.target,
                            b: shape_id as u32,
                            pos: sp.pos,
                            magnitude: 0.0,
                            tick,
                        },
                    );
                    continue;
                };

                let col_evts = (sp.spawn_flags & SPAWN_FLAG_COLLISION_EVENTS) != 0;
                let sleeping = (sp.spawn_flags & SPAWN_FLAG_SLEEPING) != 0;
                let renderable = (sp.spawn_flags & SPAWN_FLAG_RENDERABLE) != 0;
                let scale = if sp.scale.is_finite() && sp.scale > 0.0 {
                    sp.scale
                } else {
                    1.0
                };

                if !physics.activate_pooled_body_for_entity(
                    pool_slot,
                    entity_idx,
                    shape_id,
                    sp.pos,
                    [0.0, 0.0, 0.0, 1.0],
                    col_evts,
                    sleeping,
                ) {
                    reg.rollback_body_slot(entity_idx);
                    reg.free_with_subsystems(
                        cmd.target,
                        aosoa,
                        physics,
                        nav.as_deref_mut(),
                        ai.as_deref_mut(),
                        hierarchy.as_deref_mut(),
                    );
                    push_game_event_opt(
                        events.as_deref_mut(),
                        GameEvent {
                            kind: GAME_EVENT_SPAWN_FAILED,
                            flags: 4,
                            aux16: shape_id,
                            a: cmd.target,
                            b: shape_id as u32,
                            pos: sp.pos,
                            magnitude: 0.0,
                            tick,
                        },
                    );
                    continue;
                }

                let bound_r = bounding_radius_for_shape(&shape_specs[shape_id as usize]);
                aosoa.spawn_entity_at(
                    entity_idx,
                    sp.pos,
                    [0.0, 0.0, 0.0, 1.0],
                    scale,
                    bound_r,
                    [0.0; 3],
                    0.0,
                    sp.cohort_bucket,
                    renderable,
                );
                reg.tags[entity_idx as usize] = sp.tags;
                reg.flags[entity_idx as usize] = sp.spawn_flags;
                apply_cohort_ai_on_spawn(
                    ai,
                    ai_budget,
                    seed,
                    cohort_ai_words,
                    sp.cohort_bucket,
                    entity_idx,
                    sp.pos,
                );
            }

            GAME_OP_SPAWN_LIGHT => {
                let sp = unsafe { cmd.payload.spawn };
                let Some(reg) = entities_opt.as_deref_mut() else {
                    push_game_event_opt(
                        events.as_deref_mut(),
                        GameEvent {
                            kind: GAME_EVENT_SPAWN_FAILED,
                            flags: 0,
                            aux16: cmd.aux16,
                            a: cmd.target,
                            b: cmd.aux16 as u32,
                            pos: sp.pos,
                            magnitude: 0.0,
                            tick,
                        },
                    );
                    continue;
                };
                let Some(entity_idx) = reg.index_of_live(cmd.target) else {
                    push_game_event_opt(
                        events.as_deref_mut(),
                        GameEvent {
                            kind: GAME_EVENT_SPAWN_FAILED,
                            flags: 1,
                            aux16: cmd.aux16,
                            a: cmd.target,
                            b: cmd.aux16 as u32,
                            pos: sp.pos,
                            magnitude: 0.0,
                            tick,
                        },
                    );
                    continue;
                };

                let renderable = (sp.spawn_flags & SPAWN_FLAG_RENDERABLE) != 0;
                let scale = if sp.scale.is_finite() && sp.scale > 0.0 {
                    sp.scale
                } else {
                    1.0
                };
                aosoa.spawn_entity_at(
                    entity_idx,
                    sp.pos,
                    [0.0, 0.0, 0.0, 1.0],
                    scale,
                    0.5,
                    [0.0; 3],
                    0.0,
                    sp.cohort_bucket,
                    renderable,
                );
                if cmd.aux16 == 1 {
                    aosoa.mask_tier_b_crowd.insert(entity_idx);
                } else {
                    aosoa.mask_tier_b_ballistic.insert(entity_idx);
                }
                reg.tags[entity_idx as usize] = sp.tags;
                reg.flags[entity_idx as usize] = sp.spawn_flags;
                apply_cohort_ai_on_spawn(
                    ai,
                    ai_budget,
                    seed,
                    cohort_ai_words,
                    sp.cohort_bucket,
                    entity_idx,
                    sp.pos,
                );
            }

            GAME_OP_DESPAWN => {
                if let Some(reg) = entities_opt.as_deref_mut() {
                    if let Some(entity_idx) = reg.index_of_live(cmd.target) {
                        if let Some(a) = anim_opt.as_deref_mut() {
                            a.despawn_entity(entity_idx);
                        }
                        reg.free_with_subsystems(
                            cmd.target,
                            aosoa,
                            physics,
                            nav.as_deref_mut(),
                            ai.as_deref_mut(),
                            hierarchy.as_deref_mut(),
                        );
                    }
                }
            }

            GAME_OP_TELEPORT => {
                let pq = unsafe { cmd.payload.pose };
                let Some(reg) = entities_opt.as_deref() else {
                    continue;
                };
                let Some(entity_idx) = reg.index_of_live(cmd.target) else {
                    continue;
                };
                let raw_q = decode_snorm16_quat(pq.quat_snorm16);
                let preserve = (cmd.flags & 0x80) != 0 && pq.quat_snorm16 == [0, 0, 0, 32767];
                let quat = if preserve {
                    aosoa.entity_pose(entity_idx).1
                } else {
                    raw_q
                };
                aosoa.teleport_entity(
                    entity_idx,
                    pq.pos,
                    quat,
                    aosoa.mask_renderable.contains(entity_idx),
                );
                if let Some(slot) = reg.body_slot(entity_idx) {
                    physics.teleport_pooled_body(slot, pq.pos, quat, true);
                }
            }

            GAME_OP_SET_LIN_VEL => {
                let vp = unsafe { cmd.payload.vec3 };
                let Some(reg) = entities_opt.as_deref() else {
                    continue;
                };
                let Some(entity_idx) = reg.index_of_live(cmd.target) else {
                    continue;
                };
                aosoa.set_entity_velocity(entity_idx, vp.v);
                if let Some(slot) = reg.body_slot(entity_idx) {
                    physics.set_body_velocity(slot, Some(vp.v), None);
                }
            }

            GAME_OP_SET_ANG_VEL => {
                let vp = unsafe { cmd.payload.vec3 };
                let Some(reg) = entities_opt.as_deref() else {
                    continue;
                };
                let Some(entity_idx) = reg.index_of_live(cmd.target) else {
                    continue;
                };
                let idx = entity_idx as usize;
                aosoa.motion[idx >> 2].spin_rate[idx & 3] =
                    if vp.v[1].is_finite() { vp.v[1] } else { 0.0 };
                if let Some(slot) = reg.body_slot(entity_idx) {
                    physics.set_body_velocity(slot, None, Some(vp.v));
                }
            }

            GAME_OP_APPLY_IMPULSE => {
                let vp = unsafe { cmd.payload.vec3 };
                let Some(reg) = entities_opt.as_deref() else {
                    continue;
                };
                let Some(entity_idx) = reg.index_of_live(cmd.target) else {
                    continue;
                };
                if let Some(slot) = reg.body_slot(entity_idx) {
                    let pt = if vp.p == [0.0; 3] { None } else { Some(vp.p) };
                    physics.apply_body_impulse(slot, vp.v, pt);
                } else {
                    let idx = entity_idx as usize;
                    let c = idx >> 2;
                    let l = idx & 3;
                    if vp.v[0].is_finite() && vp.v[1].is_finite() && vp.v[2].is_finite() {
                        aosoa.motion[c].vel_x[l] += vp.v[0];
                        aosoa.motion[c].vel_y[l] += vp.v[1];
                        aosoa.motion[c].vel_z[l] += vp.v[2];
                    }
                }
            }

            GAME_OP_PLAY_SOUND_3D => {
                let sp = unsafe { cmd.payload.sound };
                let bus_id = cmd.flags & 0x07;
                let priority = (cmd.flags >> 3) & 0x07;
                let looping = (cmd.flags & 0x40) != 0;
                let duration_ticks = if looping { 0 } else { sp.duration_ticks.max(1) };
                let base_gain = (sp.gain_unorm16 as f32) * (1.0 / 65535.0);
                let pitch_q4_12 = if sp.pitch_q8_8 == 0 {
                    gerry_abi::AUDIO_PITCH_Q4_12_ONE
                } else {
                    sp.pitch_q8_8.saturating_mul(16)
                };
                let fade_samples =
                    (sp.fade_ms as u32).saturating_mul(48).min(u16::MAX as u32) as u16;
                let voice_token = (cmd.target & 0xFFFF) as u16;
                let attached_idx = if sp.attach_entity == GAME_NONE_ENTITY {
                    u32::MAX
                } else {
                    entities_opt
                        .as_deref()
                        .and_then(|r| r.index_of_live(sp.attach_entity))
                        .unwrap_or(u32::MAX)
                };
                acoustics.register_voice(
                    voice_token,
                    cmd.aux16 as u32,
                    bus_id,
                    priority,
                    attached_idx,
                    sp.pos,
                    base_gain,
                    pitch_q4_12,
                    duration_ticks,
                    fade_samples,
                    tick,
                    physics,
                    camera.curr_pos,
                    outbox,
                );
            }

            GAME_OP_STOP_VOICE => {
                let voice_token = if cmd.target != 0 {
                    (cmd.target & 0xFFFF) as u16
                } else {
                    cmd.aux16
                };
                acoustics.stop_voice(voice_token, tick, outbox);
            }

            GAME_OP_SET_CAMERA_POSE => {
                let pq = unsafe { cmd.payload.pose };
                let quat = decode_snorm16_quat(pq.quat_snorm16);
                camera.set_external_pose(
                    Vec3::from_array(pq.pos),
                    Quat::from_xyzw(quat[0], quat[1], quat[2], quat[3]),
                );
            }

            GAME_OP_SET_CAMERA_MODE => {
                let fp = unsafe { cmd.payload.flags };
                let builtin = (cmd.flags & 1) != 0 || (fp.set_mask & 1) != 0;
                if builtin {
                    *world_flags |= WORLD_FLAG_BUILTIN_PLAYER;
                } else {
                    *world_flags &= !WORLD_FLAG_BUILTIN_PLAYER;
                }
                camera.set_builtin_mode(builtin);
            }

            GAME_OP_SET_ENTITY_FLAGS => {
                let fp = unsafe { cmd.payload.flags };
                let Some(reg) = entities_opt.as_deref_mut() else {
                    continue;
                };
                let Some(entity_idx) = reg.index_of_live(cmd.target) else {
                    continue;
                };
                let cur = reg.flags[entity_idx as usize] as u32;
                let next = (cur | fp.set_mask) & !fp.clear_mask;
                reg.flags[entity_idx as usize] = next as u16;
                aosoa.set_renderable(entity_idx, (next & (SPAWN_FLAG_RENDERABLE as u32)) != 0);
                if (fp.clear_mask & (SPAWN_FLAG_TIER_B as u32)) != 0 {
                    aosoa.mask_tier_b_crowd.remove(entity_idx);
                    aosoa.mask_tier_b_ballistic.remove(entity_idx);
                }
                if (next & ENTITY_FLAG_EXT_LOD_CROWD) != 0 {
                    aosoa.mask_lod_crowd.insert(entity_idx);
                } else if (fp.clear_mask & ENTITY_FLAG_EXT_LOD_CROWD) != 0 {
                    aosoa.mask_lod_crowd.remove(entity_idx);
                }
                if let Some(a) = anim_opt.as_deref_mut() {
                    if (next & ENTITY_FLAG_EXT_HERO) != 0 {
                        a.mask_hero_eligible.insert(entity_idx);
                    } else if (fp.clear_mask & ENTITY_FLAG_EXT_HERO) != 0 {
                        a.mask_hero_eligible.remove(entity_idx);
                    }
                }
            }

            GAME_OP_SET_GRAVITY => {
                let vp = unsafe { cmd.payload.vec3 };
                physics.set_gravity(vp.v);
            }

            GAME_OP_SET_ANIM_CLIP => {
                if let Some(a) = anim_opt.as_deref_mut() {
                    let target_idx = entities_opt
                        .as_deref()
                        .and_then(|r| r.index_of_live(cmd.target))
                        .or(if (cmd.target as usize) < WORLD_MAX_ENTITIES {
                            Some(cmd.target)
                        } else {
                            None
                        });
                    if let Some(entity_idx) = target_idx {
                        let words = unsafe { cmd.payload.raw_words };
                        let fx = ((words[4] & 0xFF) as f32) / 255.0;
                        if (cmd.flags & ANIM_FLAG_FX_ONLY) != 0 {
                            a.set_entity_fx(entity_idx, fx);
                        } else {
                            let rate = f32::from_bits(words[0]);
                            let phase_or_blend = f32::from_bits(words[1]);
                            let clip_a = (cmd.aux16 & 0xFF) as u8;
                            let clip_b = (cmd.aux16 >> 8) as u8;
                            let looping = (cmd.flags & ANIM_FLAG_LOOP) != 0;
                            let hero = (cmd.flags & ANIM_FLAG_HERO) != 0;
                            let emit = (cmd.flags & ANIM_FLAG_EMIT_EVENTS) != 0;
                            let mut a_flags = ANIM_FLAG_PLAYING;
                            if looping {
                                a_flags |= ANIM_FLAG_LOOP;
                            }
                            if hero {
                                a_flags |= ANIM_FLAG_HERO;
                            }
                            if emit {
                                a_flags |= ANIM_FLAG_EMIT_EVENTS;
                            }
                            let (phase, blend) = if (cmd.flags & 0x80) != 0 {
                                (0.0, phase_or_blend)
                            } else {
                                (phase_or_blend, 0.0)
                            };
                            a.set_entity_clip(
                                entity_idx,
                                clip_a,
                                clip_b,
                                phase,
                                if rate == 0.0 { 1.0 } else { rate },
                                blend,
                                words[2] as f32,
                                a_flags,
                                (words[3] & 0xFF) as u8,
                            );
                            a.set_entity_fx(entity_idx, fx);
                        }
                    }
                }
            }

            GAME_OP_SET_BODY_CONFIG => {
                let words = unsafe { cmd.payload.raw_words };
                let Some(slot) = entities_opt
                    .as_deref()
                    .and_then(|r| r.index_of_live(cmd.target))
                    .and_then(|idx| entities_opt.as_deref().and_then(|r| r.body_slot(idx)))
                else {
                    continue;
                };
                let _ = physics.set_body_config(slot, cmd.aux16, words);
            }

            GAME_OP_CHAR_CREATE => {
                let words = unsafe { cmd.payload.raw_words };
                let Some(slot) = entities_opt
                    .as_deref()
                    .and_then(|r| r.index_of_live(cmd.target))
                    .and_then(|idx| entities_opt.as_deref().and_then(|r| r.body_slot(idx)))
                else {
                    continue;
                };
                let _ = physics.char_create(
                    slot,
                    cmd.aux16,
                    f32::from_bits(words[0]),
                    f32::from_bits(words[1]),
                    f32::from_bits(words[2]),
                    f32::from_bits(words[3]),
                    f32::from_bits(words[4]),
                    words[5],
                );
            }

            GAME_OP_CHAR_MOVE => {
                let vp = unsafe { cmd.payload.vec3 };
                let Some(slot) = entities_opt
                    .as_deref()
                    .and_then(|r| r.index_of_live(cmd.target))
                    .and_then(|idx| entities_opt.as_deref().and_then(|r| r.body_slot(idx)))
                else {
                    continue;
                };
                let _ = physics.char_move(slot, vp.v, 1.0 / 60.0);
            }

            GAME_OP_CHAR_REMOVE => {
                let Some(slot) = entities_opt
                    .as_deref()
                    .and_then(|r| r.index_of_live(cmd.target))
                    .and_then(|idx| entities_opt.as_deref().and_then(|r| r.body_slot(idx)))
                else {
                    continue;
                };
                let _ = physics.char_remove(slot);
            }

            GAME_OP_JOINT_CREATE => {
                let jp = unsafe { cmd.payload.joint };
                let Some(reg) = entities_opt.as_deref() else {
                    continue;
                };
                let Some(slot_a) = reg
                    .index_of_live(cmd.target)
                    .and_then(|idx| reg.body_slot(idx))
                else {
                    continue;
                };
                let slot_b = if jp.entity_b == GAME_NONE_ENTITY {
                    None
                } else {
                    let Some(sb) = reg
                        .index_of_live(jp.entity_b)
                        .and_then(|idx| reg.body_slot(idx))
                    else {
                        continue;
                    };
                    Some(sb)
                };
                let _ = physics.joint_create(cmd.aux16, slot_a, slot_b, cmd.flags, jp);
            }

            GAME_OP_JOINT_SET_MOTOR => {
                let words = unsafe { cmd.payload.raw_words };
                let _ = physics.joint_set_motor(cmd.target as u16, cmd.flags, words);
            }

            GAME_OP_JOINT_REMOVE => {
                let _ = physics.joint_remove(cmd.target as u16);
            }

            GAME_OP_SET_PARENT => {
                let words = unsafe { cmd.payload.raw_words };
                let Some(reg) = entities_opt.as_deref() else {
                    continue;
                };
                let Some(child_idx) = reg.index_of_live(cmd.target) else {
                    continue;
                };
                let parent_idx = if words[0] == GAME_NONE_ENTITY {
                    GAME_NONE_ENTITY
                } else {
                    let Some(pi) = reg.index_of_live(words[0]) else {
                        continue;
                    };
                    pi
                };
                if parent_idx == GAME_NONE_ENTITY && hierarchy.is_none() {
                    continue;
                }
                let h = hierarchy.get_or_insert_with(TransformHierarchy::boxed_new);
                let _ = h.set_parent(child_idx, parent_idx, cmd.aux16, aosoa);
            }

            GAME_OP_SET_LOCAL_POSE => {
                let pq = unsafe { cmd.payload.pose };
                let Some(reg) = entities_opt.as_deref() else {
                    continue;
                };
                let Some(child_idx) = reg.index_of_live(cmd.target) else {
                    continue;
                };
                if let Some(h) = hierarchy.as_deref_mut() {
                    let rot = decode_snorm16_quat(pq.quat_snorm16);
                    let scale = if pq._reserved == 0 {
                        1.0
                    } else {
                        f32::from_bits(pq._reserved)
                    };
                    let _ = h.set_local_pose(child_idx, pq.pos, rot, scale);
                }
            }

            GAME_OP_NAV_SET_TILED_GOAL => {
                let np = unsafe { cmd.payload.nav };
                let n = nav.get_or_insert_with(|| {
                    let mut nw = NavWorld::boxed_new();
                    nw.grid.bake_static(physics.static_scene_mut());
                    nw
                });
                let nc = NavCommand::SetTiledGoal {
                    goal_id: cmd.target,
                    x: np.coords[0],
                    z: np.coords[1],
                };
                let scene = physics.static_scene_mut();
                n.apply_command(nc, scene, aosoa);
            }

            #[cfg(feature = "vertical-slice")]
            GAME_OP_SLICE_BREACH_DOOR => {
                if let Some(sw) = slice_opt.as_deref_mut() {
                    sw.director.request_breach();
                }
            }
            #[cfg(not(feature = "vertical-slice"))]
            GAME_OP_SLICE_BREACH_DOOR => {}

            GAME_OP_SLICE_RESTART => {
                *pending_slice_restart = true;
            }

            GAME_OP_NAV_CONFIGURE..=GAME_OP_NAV_SET_AVOIDANCE => {
                if let Some(n) = nav.as_deref_mut() {
                    let np = unsafe { cmd.payload.nav };
                    let resolve_target = |raw: u32| -> u32 {
                        entities_opt
                            .as_deref()
                            .and_then(|r| r.index_of_live(raw))
                            .unwrap_or(raw)
                    };
                    let nav_cmd = match cmd.opcode {
                        GAME_OP_NAV_CONFIGURE => Some(NavCommand::Configure(NavGridDesc {
                            origin: [np.coords[0], np.coords[1]],
                            cell_m: np.coords[2],
                            w: np.arg0 as u16,
                            h: np.arg1 as u16,
                            y_lo: 0.05,
                            y_hi: 2.2,
                            inflate_m: NAV_DEFAULT_INFLATE_M,
                            flags_mask: NAV_MASK_DEFAULT,
                        })),
                        GAME_OP_NAV_SET_GOAL => Some(NavCommand::SetGoal {
                            slot: (cmd.target & 0xFF) as u8,
                            x: np.coords[0],
                            z: np.coords[1],
                            flags: np.arg0,
                        }),
                        GAME_OP_NAV_GOAL_ADD => Some(NavCommand::GoalAdd {
                            slot: (cmd.target & 0xFF) as u8,
                            x: np.coords[0],
                            z: np.coords[1],
                        }),
                        GAME_OP_NAV_RELEASE => Some(NavCommand::Release {
                            slot: (cmd.target & 0xFF) as u8,
                        }),
                        GAME_OP_NAV_ASSIGN => Some(NavCommand::Assign {
                            entity_id: resolve_target(cmd.target),
                            slot: (np.arg0 & 0xFF) as u8,
                            speed: np.coords[3],
                        }),
                        GAME_OP_NAV_STAMP_CIRCLE => Some(NavCommand::StampCircle {
                            stamp_id: cmd.target,
                            x: np.coords[0],
                            z: np.coords[1],
                            radius: np.coords[2],
                            cost: (np.arg0 & 0xFF) as u8,
                        }),
                        GAME_OP_NAV_UNSTAMP => Some(NavCommand::Unstamp {
                            stamp_id: cmd.target,
                        }),
                        GAME_OP_NAV_SET_AVOIDANCE => Some(NavCommand::SetAvoidance {
                            enabled: np.arg1 != 0 || cmd.flags != 0,
                            focus_x: np.coords[0],
                            focus_z: np.coords[1],
                            radius: np.coords[2],
                            max_near: np.arg0,
                        }),
                        _ => None,
                    };
                    if let Some(nc) = nav_cmd {
                        let slot_sync = match nc {
                            NavCommand::Assign {
                                entity_id, slot, ..
                            } if slot < 4 => Some((entity_id, slot)),
                            _ => None,
                        };
                        let scene = physics.static_scene_mut();
                        n.apply_command(nc, scene, aosoa);
                        if let Some((eid, slot)) = slot_sync {
                            if (eid as usize) < WORLD_MAX_ENTITIES {
                                if let Some(ai_world) = ai.as_deref_mut() {
                                    ai_world.hot.set_nav_slot(eid as usize, Some(slot));
                                }
                            }
                        }
                    }
                }
            }

            GAME_OP_AI_SET_DEBUG_MASK => {
                // SAFETY: `AiPayload` is `Pod` union arm covering bytes `8..32`.
                let ap = unsafe { cmd.payload.ai };
                *debug_draw_mask = ap.arg0 & DEBUG_MASK_ALL;
                if let Some(ai_world) = ai.as_deref_mut() {
                    let _ = ai_world.apply_command(
                        &cmd,
                        entities_opt.as_deref(),
                        aosoa,
                        events.as_deref_mut(),
                        tick,
                    );
                }
            }

            GAME_OP_AI_CONFIGURE..=GAME_OP_AI_INFLUENCE_STAMP => {
                let mut init_budget = ai_budget;
                if *debug_draw_mask != 0 && init_budget.debug_mask == 0 {
                    init_budget.debug_mask = *debug_draw_mask;
                }
                let ai_world =
                    ai.get_or_insert_with(|| AiWorld::boxed_with_budget(init_budget, seed));
                ai_world.use_xy = physics.static_scene().ground_axes()[1] == 1;
                let _ = ai_world.apply_command(
                    &cmd,
                    entities_opt.as_deref(),
                    aosoa,
                    events.as_deref_mut(),
                    tick,
                );
                if cmd.opcode == GAME_OP_AI_CONFIGURE && ai_world.budget.debug_mask != 0 {
                    *debug_draw_mask = ai_world.budget.debug_mask;
                }
            }

            GAME_OP_SCENE_GROUP_SET => {
                let fp = unsafe { cmd.payload.flags };
                let group_id = (cmd.target & 0xFFFF) as u16;
                let enabled = cmd.aux16 != 0 || cmd.flags != 0;
                let gain_q8 = fp.set_mask.min(255) as u8;
                let changed = physics.set_static_group_enabled(group_id, enabled, gain_q8);
                acoustics.mark_all_dirty();
                if changed {
                    if let Some(n) = nav.as_deref_mut() {
                        n.on_group_set(physics.static_scene_mut());
                        if let Some(ai_world) = ai.as_deref_mut() {
                            ai_world.on_nav_grid_changed(n.grid.grid_hash);
                        }
                    }
                }
            }

            GAME_OP_RANGE_POLISH_MIN..=GAME_OP_RANGE_POLISH_MAX => {
                let fov_y = camera.fov_y_rad;
                let pw = polish.get_or_insert_with(|| alloc_default_polish_world(fov_y));
                match cmd.opcode {
                    GAME_OP_POLISH_SET_BUCKET_LOD_SPEC => {
                        if (cmd.target as usize) < POLISH_MAX_BUCKET_SPECS {
                            let spec_in = unsafe { cmd.payload.polish_lod };
                            let bound_radius =
                                if spec_in.bound_radius.is_finite() && spec_in.bound_radius > 0.0 {
                                    spec_in.bound_radius
                                } else {
                                    BucketLodSpec::DEFAULT.bound_radius
                                };
                            let simplify_scale = if spec_in.simplify_scale.is_finite()
                                && spec_in.simplify_scale > 0.0
                            {
                                spec_in.simplify_scale
                            } else {
                                1.0
                            };
                            let lod1_error =
                                if spec_in.lod1_error.is_finite() && spec_in.lod1_error > 0.0 {
                                    spec_in.lod1_error
                                } else {
                                    0.0
                                };
                            let lod2_error =
                                if spec_in.lod2_error.is_finite() && spec_in.lod2_error > 0.0 {
                                    spec_in.lod2_error.max(lod1_error)
                                } else {
                                    0.0
                                };
                            let subpixel_min_px = if spec_in.subpixel_min_px.is_finite()
                                && spec_in.subpixel_min_px > 0.0
                            {
                                spec_in.subpixel_min_px
                            } else {
                                pw.cull_policy.default_subpixel_min_px
                            };
                            let max_distance =
                                if spec_in.max_distance.is_finite() && spec_in.max_distance > 0.0 {
                                    spec_in.max_distance
                                } else {
                                    0.0
                                };
                            let hysteresis_ratio = if cmd.aux16 > 0 {
                                ((cmd.aux16 as f32) * 1.0e-4).clamp(0.0, 0.90)
                            } else {
                                pw.cull_policy.default_hysteresis_ratio
                            };
                            pw.set_bucket_spec(
                                cmd.target as u8,
                                BucketLodSpec {
                                    bound_radius,
                                    simplify_scale,
                                    lod_errors: [0.0, lod1_error, lod2_error],
                                    subpixel_min_px,
                                    max_distance,
                                    hysteresis_ratio,
                                },
                            );
                            pw.lod_state.trigger_full_eval(1);
                        }
                    }

                    GAME_OP_POLISH_SET_GOVERNOR_CFG => {
                        let gc = unsafe { cmd.payload.polish_gov };
                        let target_frame_us = if gc.target_frame_us > 0 {
                            gc.target_frame_us
                        } else {
                            pw.telemetry.target_frame_us()
                        };
                        pw.telemetry.set_target_frame_us(target_frame_us);
                        let det_lock = cfg!(feature = "deterministic")
                            || (gc.flags & POLISH_GOVERNOR_CFG_FLAG_DETERMINISTIC_LOCK) != 0;
                        let lod_min = if gc.lod_bias_min_q8 > 0 {
                            gc.lod_bias_min_q8.clamp(192, POLISH_Q8_ONE)
                        } else {
                            GovernorConfig::DEFAULT_LOD_BIAS_MIN_Q8
                        };
                        let lod_max = if gc.lod_bias_max_q8 > 0 {
                            gc.lod_bias_max_q8.clamp(POLISH_Q8_ONE, 384)
                        } else {
                            GovernorConfig::DEFAULT_LOD_BIAS_MAX_Q8
                        };
                        let gov_cfg = GovernorConfig {
                            mode: GovernorMode::from_u8(gc.mode),
                            is_mobile: pw.governor.config().is_mobile,
                            deterministic_lock: det_lock,
                            target_frame_us,
                            render_scale_min_q8: if gc.render_scale_min_q8 > 0 {
                                gc.render_scale_min_q8.clamp(171, POLISH_Q8_ONE)
                            } else {
                                GovernorConfig::DEFAULT_RENDER_SCALE_MIN_Q8
                            },
                            lod_bias_min_q8: lod_min,
                            lod_bias_max_q8: lod_max,
                            vfx_budget_min_q8: if gc.vfx_budget_min_q8 > 0 {
                                gc.vfx_budget_min_q8.clamp(64, POLISH_Q8_ONE)
                            } else {
                                GovernorConfig::DEFAULT_VFX_BUDGET_MIN_Q8
                            },
                            downgrade_frames: if gc.downgrade_frames > 0 {
                                gc.downgrade_frames
                            } else {
                                GovernorConfig::DEFAULT_DOWNGRADE_FRAMES
                            },
                            upgrade_frames: if gc.upgrade_frames > 0 {
                                gc.upgrade_frames
                            } else {
                                GovernorConfig::DEFAULT_UPGRADE_FRAMES
                            },
                            cooldown_frames: if gc.cooldown_frames > 0 {
                                gc.cooldown_frames
                            } else {
                                GovernorConfig::DEFAULT_COOLDOWN_FRAMES
                            },
                        };
                        pw.governor.configure(gov_cfg);
                        if gc.vram_budget_kib > 0 {
                            pw.residency.set_vram_budget_bytes(
                                (gc.vram_budget_kib as u64).saturating_mul(1024),
                            );
                        }
                    }

                    GAME_OP_POLISH_SET_CULL_POLICY => {
                        let cp = unsafe { cmd.payload.polish_cull };
                        let next_h =
                            if cp.viewport_height_px.is_finite() && cp.viewport_height_px > 1.0 {
                                cp.viewport_height_px
                            } else {
                                pw.viewport_height_px
                            };
                        let next_tan =
                            if cp.tan_half_fov_y.is_finite() && cp.tan_half_fov_y > 1.0e-5 {
                                cp.tan_half_fov_y
                            } else {
                                pw.tan_half_fov_y
                            };
                        pw.set_projection(next_h, next_tan);
                        pw.cull_policy.subpixel_cull_enabled =
                            (cp.policy_flags & POLISH_CULL_POLICY_FLAG_SUBPIXEL) != 0;
                        pw.cull_policy.per_entity_lod_enabled =
                            (cp.policy_flags & POLISH_CULL_POLICY_FLAG_PER_ENTITY_LOD) != 0;
                        if cp.subpixel_min_px.is_finite() && cp.subpixel_min_px > 0.0 {
                            pw.cull_policy.default_subpixel_min_px = cp.subpixel_min_px;
                        }
                        if cp.hysteresis_ratio.is_finite() && cp.hysteresis_ratio > 0.0 {
                            pw.cull_policy.default_hysteresis_ratio =
                                cp.hysteresis_ratio.clamp(0.0, 0.90);
                        }
                        if cp.min_dwell_frames > 0 {
                            pw.cull_policy.min_dwell_frames = cp.min_dwell_frames;
                        }
                        if (cp.policy_flags & POLISH_CULL_POLICY_FLAG_FORCE_EVAL) != 0
                            || cp.viewport_height_px > 1.0
                            || cp.tan_half_fov_y > 1.0e-5
                        {
                            pw.lod_state.trigger_full_eval(1);
                        }
                    }

                    GAME_OP_POLISH_LOCK_CULL => {
                        let lock = cmd.target != 0 || cmd.aux16 != 0;
                        pw.cull_policy.lock_cull = lock;
                        if lock {
                            if (cmd.flags & 1) != 0 {
                                let pq = unsafe { cmd.payload.pose };
                                let pos = Vec3::new(
                                    if pq.pos[0].is_finite() {
                                        pq.pos[0]
                                    } else {
                                        0.0
                                    },
                                    if pq.pos[1].is_finite() {
                                        pq.pos[1]
                                    } else {
                                        0.0
                                    },
                                    if pq.pos[2].is_finite() {
                                        pq.pos[2]
                                    } else {
                                        0.0
                                    },
                                );
                                let q = decode_snorm16_quat(pq.quat_snorm16);
                                *locked_cull_pose =
                                    Some((pos, Quat::from_xyzw(q[0], q[1], q[2], q[3])));
                            } else {
                                *locked_cull_pose = Some((camera.curr_pos, camera.orientation()));
                            }
                        } else {
                            *locked_cull_pose = None;
                            pw.lod_state.trigger_full_eval(1);
                        }
                    }

                    _ => {}
                }
            }

            _ => {}
        }
    }

    cmd_buf.header.count = 0;
    cmd_buf.header.applied_total = cmd_buf.header.applied_total.wrapping_add(applied);
    CommandDrainOutcome {
        applied,
        dropped: 0,
        invalid_header: false,
    }
}

/// Drains buffered physics collision events & acoustic ended voices into [`GameEventBuffer`]
/// using caller-owned pre-allocated scratch `Vec`s (`0` steady-state heap allocations).
#[allow(clippy::too_many_arguments)]
pub fn flush_collision_and_voice_events<B: PhysicsBackend>(
    physics: &mut B,
    acoustics: &mut AcousticScheduler,
    entities: Option<&EntityRegistry>,
    col_scratch: &mut Vec<PhysicsCollisionEvent>,
    voice_scratch: &mut Vec<EndedVoiceEvent>,
    mut events: Option<&mut GameEventBuffer>,
    tick: u32,
) {
    col_scratch.clear();
    let dropped_cols = physics.drain_collision_events(col_scratch);
    if let Some(ev) = events.as_deref_mut() {
        ev.header.dropped = ev.header.dropped.saturating_add(dropped_cols);
    }

    let resolve_handle = |raw_idx: u32| -> u32 {
        if raw_idx == GAME_NONE_ENTITY {
            GAME_NONE_ENTITY
        } else if let Some(reg) = entities {
            reg.handle_at(raw_idx)
        } else {
            raw_idx
        }
    };

    for ce in col_scratch.drain(..) {
        push_game_event_opt(
            events.as_deref_mut(),
            GameEvent {
                kind: if ce.started {
                    GAME_EVENT_COLLISION_START
                } else {
                    GAME_EVENT_COLLISION_STOP
                },
                flags: 0,
                aux16: 0,
                a: resolve_handle(ce.entity_a),
                b: resolve_handle(ce.entity_b),
                pos: ce.contact_pos,
                magnitude: ce.impulse_mag,
                tick,
            },
        );
    }

    voice_scratch.clear();
    acoustics.drain_ended_voices(voice_scratch);
    for ve in voice_scratch.drain(..) {
        push_game_event_opt(
            events.as_deref_mut(),
            GameEvent {
                kind: GAME_EVENT_VOICE_ENDED,
                flags: 0,
                aux16: ve.voice_token,
                a: ve.voice_id as u32,
                b: ve.voice_token as u32,
                pos: [0.0; 3],
                magnitude: 0.0,
                tick: ve.tick,
            },
        );
    }
}
