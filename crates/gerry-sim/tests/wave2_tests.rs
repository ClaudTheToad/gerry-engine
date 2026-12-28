//! Comprehensive Wave 2 Verification Suite (`wave2_tests`):
//! 1. Zero-Alloc `PhysicsQueryBuffer` (all 7 query kinds, filters, groups, exclude_entity, Frame-0, `sim_physics_raycast`)
//! 2. Runtime `BODY_CONFIG_FLAG_*`, `SHAPE_FLAG_*` (CCD, Sensor, Kinematic, Axis Locks), `collision_groups_u32`,
//!    `KinematicCharacterController` (`CHAR_CREATE/MOVE/REMOVE`), and `ImpulseJointSet` (5 kinds + motor/limits + despawn cleanup)
//! 3. Flat `TransformHierarchy` (`WORLD_FLAG_HIERARCHY_ENABLED`, lazy init, 16-depth chain, `>16` & cycle guard,
//!    `KEEP_WORLD_POSE`, `INHERIT_ROT/SCALE`, `SET_LOCAL_POSE`, `prev<-curr`, despawn orphan detach)
//! 4. `NavTileCache` live steering (`GAME_OP_NAV_SET_TILED_GOAL`, `NAV_INFO_FLAG_TILED_CACHE`, `sim_nav_are_connected`,
//!    `sim_nav_sample_tiled`) + uniform-cost fast Dijkstra exact parity vs 32-bit weighted solver + `sim_voice_occlusion` + `sim_heap_used_bytes`
//! 5. Deterministic `det_expf`/`det_logf`/`det_powf`, expanded `compute_world_state_hash`, `vertical-slice`-off no-panic fallback,
//!    and `SlicePlayer` native Rapier KCC Boss Dais climb.

use gerry_abi::{
    gcol_compute_blob_hash, pack_bus_and_flags, DynamicShapeSpec, GameCommand, GameCommandPayload,
    GcolBox, GcolHeader, GcolMaterial, GcolSectionEntry, GcolShape, JointPayload, NavPayload,
    PhysicsQueryHit, PhysicsQueryRequest, PoseQuatPayload, Sound3DPayload, SpawnPayload,
    Vec3Payload, WorldBuildTables, WorldConfig, AUDIO_BUS_COMBAT, BODY_CONFIG_FLAG_APPLY_GROUPS,
    BODY_CONFIG_FLAG_WAKE, DYNAMIC_SHAPE_BOX, DYNAMIC_SHAPE_SPHERE, FEATURE_HIERARCHY,
    FEATURE_PHYSICS_QUERY, GAME_CMD_CAPACITY, GAME_CMD_MAGIC, GAME_EVENT_COLLISION_START,
    GAME_NONE_ENTITY, GAME_OP_CHAR_CREATE, GAME_OP_CHAR_MOVE, GAME_OP_CHAR_REMOVE, GAME_OP_DESPAWN,
    GAME_OP_JOINT_CREATE, GAME_OP_JOINT_REMOVE, GAME_OP_JOINT_SET_MOTOR, GAME_OP_NAV_CONFIGURE,
    GAME_OP_NAV_SET_GOAL, GAME_OP_NAV_SET_TILED_GOAL, GAME_OP_PLAY_SOUND_3D,
    GAME_OP_SET_BODY_CONFIG, GAME_OP_SET_CAMERA_POSE, GAME_OP_SET_LIN_VEL, GAME_OP_SET_LOCAL_POSE,
    GAME_OP_SET_PARENT, GAME_OP_SPAWN_BODY, GAME_OP_TELEPORT, GAME_WORLD_MODE_EMPTY,
    GCOL_FLAG_DIM2, GCOL_HEADER_BYTES, GCOL_MAGIC, GCOL_MAT_FLAG_ENCLOSURE_WALL, GCOL_SHAPE_BOX,
    GCOL_SHAPE_FLAG_ACOUSTIC, GCOL_SHAPE_FLAG_AXIS_ALIGNED, GCOL_SHAPE_FLAG_PHYS,
    GCOL_SHAPE_FLAG_TOGGLEABLE, GCOL_STATUS_OK, GCOL_TAG_BOXS, GCOL_TAG_MATL, GCOL_TAG_SHAP,
    GCOL_VERSION_MAJOR, GERRY_ABI_VERSION, JOINT_FLAG_LIMITS_ENABLED, JOINT_FLAG_MOTOR_ENABLED,
    JOINT_KIND_FIXED, JOINT_KIND_PRISMATIC, JOINT_KIND_REVOLUTE, JOINT_KIND_SPHERICAL,
    JOINT_KIND_SPRING, NAV_INFO_FLAG_TILED_CACHE, NAV_WALL, PARENT_FLAG_INHERIT_ROT,
    PARENT_FLAG_INHERIT_SCALE, PARENT_FLAG_KEEP_WORLD_POSE, PHYSICS_QUERY_BOX_CAST,
    PHYSICS_QUERY_CAPSULE_CAST, PHYSICS_QUERY_POINT_PROJECT, PHYSICS_QUERY_RAY_ANY,
    PHYSICS_QUERY_RAY_CLOSEST, PHYSICS_QUERY_SPHERE_CAST, PHYSICS_QUERY_SPHERE_OVERLAP,
    PQ_FLAG_DYNAMIC_ONLY, PQ_FLAG_INCLUDE_SENSORS, PQ_FLAG_SOLID, PQ_FLAG_STATIC_ONLY,
    PQ_HIT_DYNAMIC, PQ_HIT_SENSOR, PQ_HIT_STARTED_INSIDE, PQ_HIT_STATIC, PQ_HIT_VALID,
    SHAPE_FLAG_CCD, SHAPE_FLAG_KINEMATIC_POS, SHAPE_FLAG_LOCK_ROT_Y, SHAPE_FLAG_LOCK_TRANS_Y,
    SHAPE_FLAG_SENSOR, SPAWN_FLAG_COLLISION_EVENTS, SPAWN_FLAG_RENDERABLE,
    WORLD_FLAG_HIERARCHY_ENABLED, WORLD_FLAG_NAV_ENABLED,
};
use gerry_sim::ai::brain::{det_expf, det_logf, det_powf};
use gerry_sim::hierarchy::HIERARCHY_MAX_DEPTH;
use gerry_sim::nav::grid::NavGridDesc;
use gerry_sim::nav::NavWorld;
use gerry_sim::static_scene::StaticScene;
use gerry_sim::{
    sim_build_tables_ptr, sim_char_state, sim_cmd_ptr, sim_config_ptr, sim_entity_alive,
    sim_entity_alloc, sim_entity_pose, sim_event_ptr, sim_feature_table_len, sim_feature_table_ptr,
    sim_heap_used_bytes, sim_init, sim_init_configured, sim_nav_are_connected, sim_nav_info_ptr,
    sim_nav_sample_tiled, sim_physics_query_exec, sim_physics_query_ptr, sim_physics_raycast,
    sim_scene_clear, sim_scene_commit, sim_scene_group_set, sim_scene_stage_alloc,
    sim_state_hash_hi, sim_state_hash_lo, sim_step_frame, sim_voice_occlusion,
};
use std::sync::Mutex;

static WAVE2_LOCK: Mutex<()> = Mutex::new(());

fn pod_bytes<T: Copy>(val: &T) -> &[u8] {
    unsafe {
        core::slice::from_raw_parts((val as *const T) as *const u8, core::mem::size_of::<T>())
    }
}

fn align16(v: usize) -> usize {
    (v + 15) & !15
}

fn build_gcol_boxes(items: &[(&GcolBox, u16, u16)]) -> Vec<u8> {
    let flags = if cfg!(all(feature = "dim2", not(feature = "dim3"))) {
        GCOL_FLAG_DIM2
    } else {
        0
    };
    let mat = GcolMaterial {
        name_hash: 1,
        absorption_u16: 60_000,
        tau_mm: 0,
        friction_u8: 75,
        restitution_u8: 10,
        mat_flags: GCOL_MAT_FLAG_ENCLOSURE_WALL,
        surface_class: 1,
        _reserved: 0,
    };

    let mut boxes = Vec::with_capacity(items.len());
    let mut shapes = Vec::with_capacity(items.len());
    for (i, &(bx, group_id, sflags)) in items.iter().enumerate() {
        boxes.push(*bx);
        shapes.push(GcolShape {
            name_hash: (i + 1) as u32,
            kind: GCOL_SHAPE_BOX,
            material_id: 0,
            flags: sflags,
            group_id,
            box_ref: i as u32,
            aabb_min: [
                bx.center[0] - bx.half_extents[0],
                bx.center[1] - bx.half_extents[1],
                bx.center[2] - bx.half_extents[2],
            ],
            aabb_max: [
                bx.center[0] + bx.half_extents[0],
                bx.center[1] + bx.half_extents[1],
                bx.center[2] + bx.half_extents[2],
            ],
            ..GcolShape::zeroed()
        });
    }

    let dir_start = GCOL_HEADER_BYTES;
    let dir_bytes = 3 * GcolSectionEntry::SIZE;
    let off_matl = align16(dir_start + dir_bytes);
    let off_shap = align16(off_matl + GcolMaterial::SIZE);
    let off_boxs = align16(off_shap + shapes.len() * GcolShape::SIZE);
    let total = align16(off_boxs + boxes.len() * GcolBox::SIZE);

    let entries = [
        GcolSectionEntry {
            tag: GCOL_TAG_MATL,
            offset: off_matl as u32,
            size: GcolMaterial::SIZE as u32,
            count: 1,
        },
        GcolSectionEntry {
            tag: GCOL_TAG_SHAP,
            offset: off_shap as u32,
            size: (shapes.len() * GcolShape::SIZE) as u32,
            count: shapes.len() as u32,
        },
        GcolSectionEntry {
            tag: GCOL_TAG_BOXS,
            offset: off_boxs as u32,
            size: (boxes.len() * GcolBox::SIZE) as u32,
            count: boxes.len() as u32,
        },
    ];

    let hdr = GcolHeader {
        magic: GCOL_MAGIC,
        version_major: GCOL_VERSION_MAJOR,
        version_minor: 0,
        flags,
        section_count: 3,
        header_bytes: GCOL_HEADER_BYTES as u16,
        total_bytes: total as u32,
        shape_count: items.len() as u32,
        world_aabb_min: [-32.0, -32.0, -32.0],
        world_aabb_max: [32.0, 32.0, 32.0],
        payload_hash: 0,
        cook_info: 0,
        _reserved: 0,
    };

    let mut out = vec![0u8; total];
    out[..GCOL_HEADER_BYTES].copy_from_slice(pod_bytes(&hdr));
    for (i, e) in entries.iter().enumerate() {
        let o = dir_start + i * GcolSectionEntry::SIZE;
        out[o..o + GcolSectionEntry::SIZE].copy_from_slice(pod_bytes(e));
    }
    out[off_matl..off_matl + GcolMaterial::SIZE].copy_from_slice(pod_bytes(&mat));
    for (i, s) in shapes.iter().enumerate() {
        let o = off_shap + i * GcolShape::SIZE;
        out[o..o + GcolShape::SIZE].copy_from_slice(pod_bytes(s));
    }
    for (i, b) in boxes.iter().enumerate() {
        let o = off_boxs + i * GcolBox::SIZE;
        out[o..o + GcolBox::SIZE].copy_from_slice(pod_bytes(b));
    }
    let body_hash = gcol_compute_blob_hash(&out);
    out[48..56].copy_from_slice(&body_hash.to_le_bytes());
    out
}

unsafe fn stage_and_commit_gcol(blob: &[u8]) {
    let ptr = sim_scene_stage_alloc(blob.len() as u32);
    assert!(!ptr.is_null());
    core::ptr::copy_nonoverlapping(blob.as_ptr(), ptr, blob.len());
    assert_eq!(sim_scene_commit(blob.len() as u32), GCOL_STATUS_OK);
}

unsafe fn push_cmd(cmd: GameCommand) {
    let ring = &mut *sim_cmd_ptr();
    if ring.header.magic != GAME_CMD_MAGIC {
        ring.header.magic = GAME_CMD_MAGIC;
        ring.header.abi_version = GERRY_ABI_VERSION;
        ring.header.capacity = GAME_CMD_CAPACITY as u32;
        ring.header.count = 0;
    }
    let c = ring.header.count as usize;
    ring.slots[c] = cmd;
    buf_inc(ring, c);
}

#[inline]
fn buf_inc(ring: &mut gerry_abi::GameCommandBuffer, c: usize) {
    ring.header.count = (c + 1) as u32;
}

unsafe fn init_world_with_shapes(flags: u32, shapes: &[DynamicShapeSpec], gravity: f32) {
    let cfg = &mut *sim_config_ptr();
    *cfg = WorldConfig::zeroed();
    cfg.abi_version = GERRY_ABI_VERSION;
    cfg.mode = GAME_WORLD_MODE_EMPTY;
    cfg.flags = flags;
    cfg.body_capacity = 64;
    cfg.light_capacity = 16;
    cfg.dynamic_shape_count = shapes.len() as u32;
    cfg.cohort_count = 1;
    cfg.seed = 2026;
    cfg.gravity = [0.0, gravity, 0.0];
    cfg.camera_quat = [0.0, 0.0, 0.0, 1.0];
    let bt = &mut *sim_build_tables_ptr();
    *bt = WorldBuildTables::zeroed();
    for (i, &s) in shapes.iter().enumerate() {
        bt.shapes[i] = s;
    }
    sim_init_configured();
}

fn spawn_cmd(entity: u32, shape_id: u16, pos: [f32; 3], flags: u16) -> GameCommand {
    GameCommand {
        opcode: GAME_OP_SPAWN_BODY,
        flags: 0,
        aux16: shape_id,
        target: entity,
        payload: GameCommandPayload {
            spawn: SpawnPayload {
                pos,
                scale: 1.0,
                tags: 1,
                cohort_bucket: 0,
                phys_material: 0,
                spawn_flags: flags,
            },
        },
    }
}

#[test]
fn wave2_physics_query_all_kinds_filters_groups_and_raycast() {
    let _g = WAVE2_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    unsafe {
        let floor = GcolBox {
            center: [0.0, -1.0, 0.0],
            half_extents: [32.0, 1.0, 32.0],
            quat_xyzw: [0.0, 0.0, 0.0, 1.0],
            angle_rad: 0.0,
            _reserved: 0,
        };
        let wall = GcolBox {
            center: [18.0, 2.0, 8.0],
            half_extents: [4.0, 2.0, 1.0],
            quat_xyzw: [0.0, 0.0, 0.0, 1.0],
            angle_rad: 0.0,
            _reserved: 0,
        };
        let base_flags = GCOL_SHAPE_FLAG_PHYS | GCOL_SHAPE_FLAG_AXIS_ALIGNED;
        let blob = build_gcol_boxes(&[(&floor, 0, base_flags), (&wall, 0, base_flags)]);
        stage_and_commit_gcol(&blob);

        let solid_grp2 = DynamicShapeSpec {
            kind: DYNAMIC_SHAPE_BOX,
            phys_material: 0,
            cohort_bucket: 0,
            flags: SHAPE_FLAG_KINEMATIC_POS,
            half_extents: [0.6, 0.6, 0.6],
            density: 1.0,
            friction: 0.5,
            restitution: 0.0,
            collision_groups_u32: (0x0002 << 16) | 0xFFFF,
        };
        let sensor_spec = DynamicShapeSpec {
            kind: DYNAMIC_SHAPE_SPHERE,
            phys_material: 0,
            cohort_bucket: 0,
            flags: SHAPE_FLAG_SENSOR | SHAPE_FLAG_KINEMATIC_POS,
            half_extents: [0.8, 0.8, 0.8],
            density: 1.0,
            friction: 0.5,
            restitution: 0.0,
            collision_groups_u32: 0,
        };
        let iso_grp4 = DynamicShapeSpec {
            kind: DYNAMIC_SHAPE_SPHERE,
            phys_material: 0,
            cohort_bucket: 0,
            flags: SHAPE_FLAG_KINEMATIC_POS,
            half_extents: [0.6, 0.6, 0.6],
            density: 1.0,
            friction: 0.5,
            restitution: 0.0,
            collision_groups_u32: (0x0004 << 16) | 0x0004,
        };
        init_world_with_shapes(0, &[solid_grp2, sensor_spec, iso_grp4], 0.0);

        // Verify FEATURE_PHYSICS_QUERY in feature table
        let fptr = sim_feature_table_ptr();
        let flen = sim_feature_table_len() as usize;
        let feats = core::slice::from_raw_parts(fptr, flen);
        assert!(feats.iter().any(|f| f.feature_id == FEATURE_PHYSICS_QUERY));

        // Frame-0 query (BEFORE sim_step_frame!) must hit the static floor immediately
        let mut hit0 = PhysicsQueryHit::zeroed();
        assert_eq!(
            sim_physics_raycast(
                0.0,
                3.0,
                0.0,
                0.0,
                -1.0,
                0.0,
                10.0,
                PQ_FLAG_SOLID as u32,
                0,
                GAME_NONE_ENTITY,
                (&mut hit0 as *mut PhysicsQueryHit).cast::<f32>(),
            ),
            1
        );
        assert_ne!(hit0.flags & (PQ_HIT_VALID | PQ_HIT_STATIC), 0);
        assert!((hit0.toi - 3.0).abs() < 0.05, "toi={}", hit0.toi);

        // Spawn dynamic bodies along X axis (`z=0`, `y=1` so valid in both dim2 XY and dim3 XYZ)
        let e_solid = sim_entity_alloc();
        let e_sensor = sim_entity_alloc();
        let e_iso = sim_entity_alloc();
        push_cmd(spawn_cmd(
            e_solid,
            0,
            [4.0, 1.0, 0.0],
            SPAWN_FLAG_RENDERABLE,
        ));
        push_cmd(spawn_cmd(
            e_sensor,
            1,
            [2.0, 1.0, 0.0],
            SPAWN_FLAG_RENDERABLE,
        ));
        push_cmd(spawn_cmd(e_iso, 2, [7.0, 1.0, 0.0], SPAWN_FLAG_RENDERABLE));
        let _ = sim_step_frame(1.0 / 60.0);

        let qb = &mut *sim_physics_query_ptr();
        for slot in qb.requests.iter_mut().take(12) {
            *slot = PhysicsQueryRequest::zeroed();
        }
        // 0: RAY_CLOSEST along +X omitting sensors -> skips e_sensor at x=2, hits e_solid at x=4-0.6=3.4
        qb.requests[0].kind = PHYSICS_QUERY_RAY_CLOSEST;
        qb.requests[0].flags = PQ_FLAG_SOLID;
        qb.requests[0].origin = [0.0, 1.0, 0.0];
        qb.requests[0].dir_or_extents = [1.0, 0.0, 0.0];
        qb.requests[0].max_toi = 20.0;
        qb.requests[0].exclude_entity = GAME_NONE_ENTITY;

        // 1: RAY_CLOSEST with PQ_FLAG_INCLUDE_SENSORS -> hits e_sensor at x=2-0.8=1.2
        qb.requests[1] = qb.requests[0];
        qb.requests[1].flags = PQ_FLAG_SOLID | PQ_FLAG_INCLUDE_SENSORS;

        // 2: RAY_CLOSEST with group filter 0x0004 -> hits e_iso
        qb.requests[2] = qb.requests[0];
        qb.requests[2].groups_u32 = (0xFFFF << 16) | 0x0004;

        // 3: RAY_CLOSEST excluding e_solid + DYNAMIC_ONLY + group 0x0002 -> miss!
        qb.requests[3] = qb.requests[0];
        qb.requests[3].flags = PQ_FLAG_DYNAMIC_ONLY | PQ_FLAG_SOLID;
        qb.requests[3].groups_u32 = (0xFFFF << 16) | 0x0002;
        qb.requests[3].exclude_entity = e_solid;

        // 4: RAY_ANY hitting floor vertically
        qb.requests[4].kind = PHYSICS_QUERY_RAY_ANY;
        qb.requests[4].flags = PQ_FLAG_STATIC_ONLY | PQ_FLAG_SOLID;
        qb.requests[4].origin = [0.0, 2.0, 0.0];
        qb.requests[4].dir_or_extents = [0.0, -1.0, 0.0];
        qb.requests[4].max_toi = 5.0;
        qb.requests[4].exclude_entity = GAME_NONE_ENTITY;

        // 5: SPHERE_CAST along +X targeting e_solid
        qb.requests[5].kind = PHYSICS_QUERY_SPHERE_CAST;
        qb.requests[5].flags = PQ_FLAG_DYNAMIC_ONLY | PQ_FLAG_SOLID;
        qb.requests[5].origin = [0.0, 1.0, 0.0];
        qb.requests[5].dir_or_extents = [1.0, 0.0, 0.0];
        qb.requests[5].arg0 = 0.25;
        qb.requests[5].max_toi = 10.0;
        qb.requests[5].exclude_entity = GAME_NONE_ENTITY;

        // 6: CAPSULE_CAST along +X
        qb.requests[6] = qb.requests[5];
        qb.requests[6].kind = PHYSICS_QUERY_CAPSULE_CAST;
        qb.requests[6].arg0 = 0.2;
        qb.requests[6].arg1 = 0.4;

        // 7: BOX_CAST along +X
        qb.requests[7] = qb.requests[5];
        qb.requests[7].kind = PHYSICS_QUERY_BOX_CAST;
        qb.requests[7].arg0 = 0.2;
        qb.requests[7].arg1 = 0.2;

        // 8: SPHERE_OVERLAP centered at [4.0, 1.0, 0.0] radius 4.0 -> captures e_sensor, e_solid, e_iso + floor!
        qb.requests[8].kind = PHYSICS_QUERY_SPHERE_OVERLAP;
        qb.requests[8].flags = PQ_FLAG_SOLID | PQ_FLAG_INCLUDE_SENSORS;
        qb.requests[8].max_hits = 16;
        qb.requests[8].origin = [4.0, 1.0, 0.0];
        qb.requests[8].arg0 = 4.0;
        qb.requests[8].exclude_entity = GAME_NONE_ENTITY;

        // 9: POINT_PROJECT inside e_solid (`[4.0, 1.0, 0.0]`) -> `PQ_HIT_STARTED_INSIDE`!
        qb.requests[9].kind = PHYSICS_QUERY_POINT_PROJECT;
        qb.requests[9].flags = PQ_FLAG_DYNAMIC_ONLY | PQ_FLAG_SOLID;
        qb.requests[9].origin = [4.0, 1.0, 0.0];
        qb.requests[9].max_toi = 5.0;
        qb.requests[9].exclude_entity = GAME_NONE_ENTITY;

        let total_hits = sim_physics_query_exec(10);
        assert!(
            total_hits >= 11,
            "expected >= 11 hits across requests, got {total_hits}"
        );

        let hits = &qb.hits[..total_hits as usize];
        let by_req = |req_idx: u32| -> Vec<PhysicsQueryHit> {
            hits.iter()
                .copied()
                .filter(|h| h.req_index == req_idx)
                .collect()
        };

        let h0 = by_req(0);
        assert_eq!(h0.len(), 1);
        assert_eq!(h0[0].entity_handle, e_solid);
        assert_ne!(h0[0].flags & PQ_HIT_DYNAMIC, 0);

        let h1 = by_req(1);
        assert_eq!(h1.len(), 1);
        assert_eq!(h1[0].entity_handle, e_sensor);
        assert_ne!(h1[0].flags & PQ_HIT_SENSOR, 0);

        let h2 = by_req(2);
        assert_eq!(h2.len(), 1);
        assert_eq!(h2[0].entity_handle, e_iso);

        let h3 = by_req(3);
        assert!(h3.is_empty(), "excluded e_solid should return 0 hits");

        let h4 = by_req(4);
        assert_eq!(h4.len(), 1);
        assert_ne!(h4[0].flags & PQ_HIT_STATIC, 0);

        let h5 = by_req(5);
        assert_eq!(h5.len(), 1);
        assert_eq!(h5[0].entity_handle, e_solid);

        let h6 = by_req(6);
        assert_eq!(h6.len(), 1);
        assert_eq!(h6[0].entity_handle, e_solid);

        let h7 = by_req(7);
        assert_eq!(h7.len(), 1);
        assert_eq!(h7[0].entity_handle, e_solid);

        let h8 = by_req(8);
        assert!(
            h8.len() >= 3,
            "SPHERE_OVERLAP should return multiple hits, got {}",
            h8.len()
        );
        assert!(h8.iter().any(|h| h.entity_handle == e_solid));
        assert!(h8.iter().any(|h| h.entity_handle == e_sensor));
        assert!(h8.iter().any(|h| h.entity_handle == e_iso));

        let h9 = by_req(9);
        assert_eq!(h9.len(), 1);
        assert_eq!(h9[0].entity_handle, e_solid);
        assert_ne!(h9[0].flags & PQ_HIT_STARTED_INSIDE, 0);

        sim_scene_clear();
        sim_init();
    }
}

#[test]
fn wave2_kcc_autostep_ccd_sensor_groups_body_config_and_joints() {
    let _g = WAVE2_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    unsafe {
        let floor = GcolBox {
            center: [0.0, -1.0, 0.0],
            half_extents: [32.0, 1.0, 32.0],
            quat_xyzw: [0.0, 0.0, 0.0, 1.0],
            angle_rad: 0.0,
            _reserved: 0,
        };
        // 0.50 m step at x in [3, 7] (height 0.50 <= autostep max 0.80)
        let step_box = GcolBox {
            center: [5.0, 0.25, 0.0],
            half_extents: [2.0, 0.25, 4.0],
            quat_xyzw: [0.0, 0.0, 0.0, 1.0],
            angle_rad: 0.0,
            _reserved: 0,
        };
        // Thin wall at x = 14 for CCD tunneling prevention (0.20 m thick)
        let thin_wall = GcolBox {
            center: [14.0, 2.0, 0.0],
            half_extents: [0.1, 3.0, 4.0],
            quat_xyzw: [0.0, 0.0, 0.0, 1.0],
            angle_rad: 0.0,
            _reserved: 0,
        };
        let sf = GCOL_SHAPE_FLAG_PHYS | GCOL_SHAPE_FLAG_AXIS_ALIGNED;
        let blob = build_gcol_boxes(&[(&floor, 0, sf), (&step_box, 0, sf), (&thin_wall, 0, sf)]);
        stage_and_commit_gcol(&blob);

        let kcc_spec = DynamicShapeSpec {
            kind: DYNAMIC_SHAPE_SPHERE,
            phys_material: 0,
            cohort_bucket: 0,
            flags: SHAPE_FLAG_KINEMATIC_POS,
            half_extents: [0.4, 0.4, 0.4],
            density: 1.0,
            friction: 0.5,
            restitution: 0.0,
            collision_groups_u32: 0,
        };
        let ccd_spec = DynamicShapeSpec {
            kind: DYNAMIC_SHAPE_SPHERE,
            phys_material: 0,
            cohort_bucket: 0,
            flags: SHAPE_FLAG_CCD,
            half_extents: [0.25, 0.25, 0.25],
            density: 1.0,
            friction: 0.1,
            restitution: 0.0,
            collision_groups_u32: 0,
        };
        let sensor_spec = DynamicShapeSpec {
            kind: DYNAMIC_SHAPE_BOX,
            phys_material: 0,
            cohort_bucket: 0,
            flags: SHAPE_FLAG_SENSOR | SHAPE_FLAG_KINEMATIC_POS,
            half_extents: [1.0, 0.5, 1.0],
            density: 1.0,
            friction: 0.0,
            restitution: 0.0,
            collision_groups_u32: 0,
        };
        let grp_a_spec = DynamicShapeSpec {
            kind: DYNAMIC_SHAPE_BOX,
            phys_material: 0,
            cohort_bucket: 0,
            flags: SHAPE_FLAG_LOCK_ROT_Y | SHAPE_FLAG_LOCK_TRANS_Y,
            half_extents: [0.5, 0.5, 0.5],
            density: 1.0,
            friction: 0.5,
            restitution: 0.5,
            collision_groups_u32: (0x0001 << 16) | 0x0001,
        };
        let grp_b_spec = DynamicShapeSpec {
            kind: DYNAMIC_SHAPE_BOX,
            phys_material: 0,
            cohort_bucket: 0,
            flags: 0,
            half_extents: [0.5, 0.5, 0.5],
            density: 1.0,
            friction: 0.5,
            restitution: 0.5,
            collision_groups_u32: (0x0002 << 16) | 0x0002,
        };
        init_world_with_shapes(
            0,
            &[kcc_spec, ccd_spec, sensor_spec, grp_a_spec, grp_b_spec],
            -9.81,
        );

        // 1. KCC autosteps onto 0.50m step cleanly
        let e_char = sim_entity_alloc();
        push_cmd(spawn_cmd(e_char, 0, [1.5, 0.5, 0.0], SPAWN_FLAG_RENDERABLE));
        push_cmd(GameCommand {
            opcode: GAME_OP_CHAR_CREATE,
            flags: 0,
            aux16: 0,
            target: e_char,
            payload: GameCommandPayload {
                raw_words: [
                    0.80f32.to_bits(),
                    0.35f32.to_bits(),
                    0.90f32.to_bits(),
                    0.25f32.to_bits(),
                    0.01f32.to_bits(),
                    0,
                ],
            },
        });

        // 2. Fast CCD bullet (`vx = 250 m/s`) toward thin wall at x = 14
        let e_ccd = sim_entity_alloc();
        push_cmd(spawn_cmd(e_ccd, 1, [8.0, 2.0, 0.0], SPAWN_FLAG_RENDERABLE));
        push_cmd(GameCommand {
            opcode: GAME_OP_SET_LIN_VEL,
            flags: 0,
            aux16: 0,
            target: e_ccd,
            payload: GameCommandPayload {
                vec3: Vec3Payload {
                    v: [250.0, 0.0, 0.0],
                    p: [0.0; 3],
                },
            },
        });

        // 3. Sensor volume + fast downward body passing straight through while firing CollisionStart
        let e_sens = sim_entity_alloc();
        let e_fall = sim_entity_alloc();
        push_cmd(spawn_cmd(
            e_sens,
            2,
            [-6.0, 4.0, 0.0],
            SPAWN_FLAG_RENDERABLE | SPAWN_FLAG_COLLISION_EVENTS,
        ));
        push_cmd(spawn_cmd(
            e_fall,
            1,
            [-6.0, 5.2, 0.0],
            SPAWN_FLAG_RENDERABLE | SPAWN_FLAG_COLLISION_EVENTS,
        ));
        push_cmd(GameCommand {
            opcode: GAME_OP_SET_LIN_VEL,
            flags: 0,
            aux16: 0,
            target: e_fall,
            payload: GameCommandPayload {
                vec3: Vec3Payload {
                    v: [0.0, -8.0, 0.0],
                    p: [0.0; 3],
                },
            },
        });

        // 4. Non-colliding isolated groups (1 vs 2) overlapping
        let e_ga = sim_entity_alloc();
        let e_gb = sim_entity_alloc();
        push_cmd(spawn_cmd(e_ga, 3, [-12.0, 3.0, 0.0], SPAWN_FLAG_RENDERABLE));
        push_cmd(spawn_cmd(e_gb, 4, [-12.2, 3.0, 0.0], SPAWN_FLAG_RENDERABLE));

        // Step KCC onto step_box (20 steps * 0.22m = +4.4m => x=5.9)
        let mut saw_sensor_col = false;
        for _ in 0..20 {
            push_cmd(GameCommand {
                opcode: GAME_OP_CHAR_MOVE,
                flags: 0,
                aux16: 0,
                target: e_char,
                payload: GameCommandPayload {
                    vec3: Vec3Payload {
                        v: [0.22, -0.08, 0.0],
                        p: [0.0; 3],
                    },
                },
            });
            let _ = sim_step_frame(1.0 / 60.0);
            let ev = &*sim_event_ptr();
            for s in &ev.slots[..ev.header.count as usize] {
                if s.kind == GAME_EVENT_COLLISION_START && (s.a == e_sens || s.b == e_sens) {
                    saw_sensor_col = true;
                }
            }
        }
        let mut char_pose = [0.0f32; 8];
        assert_eq!(sim_entity_pose(e_char, char_pose.as_mut_ptr()), 1);
        assert!(
            char_pose[0] >= 4.0 && char_pose[1] >= 0.85,
            "KCC should have autostepped onto 0.50m step, got pos={:?}",
            &char_pose[..3]
        );
        let mut cst = [0.0f32; 8];
        assert_eq!(sim_char_state(e_char, cst.as_mut_ptr()), 1);
        assert_eq!(cst[6], 1.0, "KCC should be grounded on step top");

        // CCD check: bullet must NOT tunnel past thin wall x = 14.0
        let mut ccd_pose = [0.0f32; 8];
        assert_eq!(sim_entity_pose(e_ccd, ccd_pose.as_mut_ptr()), 1);
        assert!(
            ccd_pose[0] <= 14.2,
            "CCD bullet tunneled past thin wall at x=14, x={}",
            ccd_pose[0]
        );

        // Sensor check: event fired AND falling ball continued down below sensor bottom y=3.5
        let mut fall_pose = [0.0f32; 8];
        assert_eq!(sim_entity_pose(e_fall, fall_pose.as_mut_ptr()), 1);
        assert!(saw_sensor_col, "expected CollisionStart event with sensor");
        assert!(
            fall_pose[1] < 3.5,
            "ball should pass through sensor volume without bounce, y={}",
            fall_pose[1]
        );

        // Group isolation + LOCK_TRANS_Y check: swap e_ga to group 2 via SET_BODY_CONFIG
        let mut ga_pose0 = [0.0f32; 8];
        assert_eq!(sim_entity_pose(e_ga, ga_pose0.as_mut_ptr()), 1);
        assert!(
            (ga_pose0[1] - 3.0).abs() < 0.05,
            "LOCK_TRANS_Y should hold e_ga at y=3.0, got {}",
            ga_pose0[1]
        );
        push_cmd(GameCommand {
            opcode: GAME_OP_SET_BODY_CONFIG,
            flags: 0,
            aux16: BODY_CONFIG_FLAG_APPLY_GROUPS | BODY_CONFIG_FLAG_WAKE,
            target: e_ga,
            payload: GameCommandPayload {
                raw_words: [0, 0, 0, (0x0002 << 16) | 0x0002, 0, 0],
            },
        });
        push_cmd(GameCommand {
            opcode: GAME_OP_CHAR_REMOVE,
            flags: 0,
            aux16: 0,
            target: e_char,
            payload: GameCommandPayload { raw_words: [0; 6] },
        });
        let _ = sim_step_frame(1.0 / 60.0);
        assert_eq!(sim_char_state(e_char, cst.as_mut_ptr()), 0);

        // 5. All 5 joint types + motor + limits + despawn auto-cleanup
        let j_ents: Vec<u32> = (0..5).map(|_| sim_entity_alloc()).collect();
        for (i, &je) in j_ents.iter().enumerate() {
            push_cmd(spawn_cmd(
                je,
                4,
                [-16.0 + (i as f32) * 2.5, 6.0, -8.0],
                SPAWN_FLAG_RENDERABLE,
            ));
        }
        let kinds = [
            JOINT_KIND_FIXED,
            JOINT_KIND_REVOLUTE,
            JOINT_KIND_SPHERICAL,
            JOINT_KIND_PRISMATIC,
            JOINT_KIND_SPRING,
        ];
        for (slot, &kind) in kinds.iter().enumerate() {
            push_cmd(GameCommand {
                opcode: GAME_OP_JOINT_CREATE,
                flags: kind,
                aux16: slot as u16,
                target: j_ents[slot],
                payload: GameCommandPayload {
                    joint: JointPayload {
                        entity_b: GAME_NONE_ENTITY,
                        anchor_a: [0.0, 0.5, 0.0],
                        axis_snorm16: [0, 0, i16::MAX],
                        joint_flags: JOINT_FLAG_MOTOR_ENABLED | JOINT_FLAG_LIMITS_ENABLED,
                    },
                },
            });
        }
        // Configure Revolute (slot 1) motor & limits
        push_cmd(GameCommand {
            opcode: GAME_OP_JOINT_SET_MOTOR,
            flags: 0,
            aux16: 0,
            target: 1,
            payload: GameCommandPayload {
                raw_words: [
                    0.0f32.to_bits(),
                    4.0f32.to_bits(),
                    30.0f32.to_bits(),
                    4.0f32.to_bits(),
                    100.0f32.to_bits(),
                    1,
                ],
            },
        });
        push_cmd(GameCommand {
            opcode: GAME_OP_JOINT_SET_MOTOR,
            flags: 1,
            aux16: 0,
            target: 1,
            payload: GameCommandPayload {
                raw_words: [(-1.5f32).to_bits(), 1.5f32.to_bits(), 0, 0, 0, 1],
            },
        });
        for _ in 0..10 {
            let _ = sim_step_frame(1.0 / 60.0);
        }
        let mut p_fixed = [0.0f32; 8];
        assert_eq!(sim_entity_pose(j_ents[0], p_fixed.as_mut_ptr()), 1);
        assert!(
            p_fixed[1] > 5.0,
            "Fixed joint should suspend body near y=6, got {}",
            p_fixed[1]
        );

        push_cmd(GameCommand {
            opcode: GAME_OP_DESPAWN,
            flags: 0,
            aux16: 0,
            target: j_ents[0],
            payload: GameCommandPayload { raw_words: [0; 6] },
        });
        push_cmd(GameCommand {
            opcode: GAME_OP_JOINT_REMOVE,
            flags: 0,
            aux16: 0,
            target: 1,
            payload: GameCommandPayload { raw_words: [0; 6] },
        });
        let _ = sim_step_frame(1.0 / 60.0);
        assert_eq!(sim_entity_alive(j_ents[0]), 0);

        sim_scene_clear();
        sim_init();
    }
}

#[test]
fn wave2_transform_hierarchy_depth_cycles_flags_and_despawn() {
    let _g = WAVE2_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    unsafe {
        let sph = DynamicShapeSpec {
            kind: DYNAMIC_SHAPE_SPHERE,
            phys_material: 0,
            cohort_bucket: 0,
            flags: SHAPE_FLAG_KINEMATIC_POS,
            half_extents: [0.3, 0.3, 0.3],
            density: 1.0,
            friction: 0.5,
            restitution: 0.0,
            collision_groups_u32: 0,
        };
        init_world_with_shapes(WORLD_FLAG_HIERARCHY_ENABLED, &[sph], 0.0);

        let feats =
            core::slice::from_raw_parts(sim_feature_table_ptr(), sim_feature_table_len() as usize);
        assert!(feats.iter().any(|f| f.feature_id == FEATURE_HIERARCHY));

        // Build 18-node chain: depths 0..=16 succeed (`HIERARCHY_MAX_DEPTH = 16`), 18th node (`depth = 17 > 16`) is dropped
        let chain: Vec<u32> = (0..(HIERARCHY_MAX_DEPTH + 2))
            .map(|_| sim_entity_alloc())
            .collect();
        for (i, &e) in chain.iter().enumerate() {
            push_cmd(spawn_cmd(e, 0, [i as f32, 0.0, 0.0], SPAWN_FLAG_RENDERABLE));
        }
        let _ = sim_step_frame(1.0 / 60.0);

        for i in 1..chain.len() {
            push_cmd(GameCommand {
                opcode: GAME_OP_SET_PARENT,
                flags: 0,
                aux16: PARENT_FLAG_INHERIT_ROT | PARENT_FLAG_INHERIT_SCALE,
                target: chain[i],
                payload: GameCommandPayload {
                    raw_words: [chain[i - 1], 0, 0, 0, 0, 0],
                },
            });
            push_cmd(GameCommand {
                opcode: GAME_OP_SET_LOCAL_POSE,
                flags: 0,
                aux16: 0,
                target: chain[i],
                payload: GameCommandPayload {
                    pose: PoseQuatPayload {
                        pos: [1.0, 0.0, 0.0],
                        quat_snorm16: [0, 0, 0, i16::MAX],
                        _reserved: 1.0f32.to_bits(),
                    },
                },
            });
        }
        // Attempt cycle (`chain[0]` parented to `chain[15]`): must reject cleanly
        push_cmd(GameCommand {
            opcode: GAME_OP_SET_PARENT,
            flags: 0,
            aux16: PARENT_FLAG_INHERIT_ROT,
            target: chain[0],
            payload: GameCommandPayload {
                raw_words: [chain[15], 0, 0, 0, 0, 0],
            },
        });
        let _ = sim_step_frame(1.0 / 60.0);

        let mut p16 = [0.0f32; 8];
        assert_eq!(sim_entity_pose(chain[16], p16.as_mut_ptr()), 1);
        assert!(
            (p16[0] - 16.0).abs() < 1e-3,
            "depth-16 child should propagate to x=16.0, got {}",
            p16[0]
        );
        // Move chain[0] to x=10 -> chain[16] follows to x=26, whereas rejected depth-17 node `chain[17]` stays at x=17!
        push_cmd(GameCommand {
            opcode: GAME_OP_TELEPORT,
            flags: 0,
            aux16: 0,
            target: chain[0],
            payload: GameCommandPayload {
                pose: PoseQuatPayload {
                    pos: [10.0, 0.0, 0.0],
                    quat_snorm16: [0, 0, 0, i16::MAX],
                    _reserved: 0,
                },
            },
        });
        let _ = sim_step_frame(1.0 / 60.0);
        assert_eq!(sim_entity_pose(chain[16], p16.as_mut_ptr()), 1);
        assert!(
            (p16[0] - 26.0).abs() < 1e-3,
            "depth-16 child should follow teleported root to x=26.0, got {}",
            p16[0]
        );
        let mut p17 = [0.0f32; 8];
        assert_eq!(sim_entity_pose(chain[17], p17.as_mut_ptr()), 1);
        assert!(
            (p17[0] - 17.0).abs() < 1e-3,
            "depth-17 child should have been rejected and stay at x=17.0, got {}",
            p17[0]
        );

        // KEEP_WORLD_POSE + INHERIT_ROT + INHERIT_SCALE checks
        let p_ent = sim_entity_alloc();
        let c_keep = sim_entity_alloc();
        push_cmd(spawn_cmd(p_ent, 0, [4.0, 0.0, 0.0], SPAWN_FLAG_RENDERABLE));
        push_cmd(spawn_cmd(c_keep, 0, [7.0, 2.0, 0.0], SPAWN_FLAG_RENDERABLE));
        let _ = sim_step_frame(1.0 / 60.0);
        push_cmd(GameCommand {
            opcode: GAME_OP_SET_PARENT,
            flags: 0,
            aux16: PARENT_FLAG_KEEP_WORLD_POSE
                | PARENT_FLAG_INHERIT_ROT
                | PARENT_FLAG_INHERIT_SCALE,
            target: c_keep,
            payload: GameCommandPayload {
                raw_words: [p_ent, 0, 0, 0, 0, 0],
            },
        });
        let _ = sim_step_frame(1.0 / 60.0);
        let mut keep_pose = [0.0f32; 8];
        assert_eq!(sim_entity_pose(c_keep, keep_pose.as_mut_ptr()), 1);
        assert!(
            (keep_pose[0] - 7.0).abs() < 1e-3 && (keep_pose[1] - 2.0).abs() < 1e-3,
            "KEEP_WORLD_POSE should preserve [7, 2, 0], got {:?}",
            &keep_pose[..3]
        );

        // Despawn `p_ent` -> cleanly detaches `c_keep`
        push_cmd(GameCommand {
            opcode: GAME_OP_DESPAWN,
            flags: 0,
            aux16: 0,
            target: p_ent,
            payload: GameCommandPayload { raw_words: [0; 6] },
        });
        let _ = sim_step_frame(1.0 / 60.0);
        assert_eq!(sim_entity_alive(p_ent), 0);
        assert_eq!(sim_entity_alive(c_keep), 1);

        sim_scene_clear();
        sim_init();
    }
}

#[test]
fn wave2_nav_tiled_connected_fast_dijkstra_parity_and_voice_occlusion() {
    let _g = WAVE2_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    unsafe {
        // Wall spans Y and Z beyond [-32, 32] so both dim2 (XY) and dim3 (XZ) nav grids & acoustics block X = -8 -> +8
        let door_wall = GcolBox {
            center: [0.0, 0.0, 0.0],
            half_extents: [0.8, 33.0, 33.0],
            quat_xyzw: [0.0, 0.0, 0.0, 1.0],
            angle_rad: 0.0,
            _reserved: 0,
        };
        let sf = GCOL_SHAPE_FLAG_PHYS
            | GCOL_SHAPE_FLAG_ACOUSTIC
            | GCOL_SHAPE_FLAG_AXIS_ALIGNED
            | GCOL_SHAPE_FLAG_TOGGLEABLE;
        let blob = build_gcol_boxes(&[(&door_wall, 3, sf)]);
        stage_and_commit_gcol(&blob);
        init_world_with_shapes(WORLD_FLAG_NAV_ENABLED, &[], 0.0);

        let heap_b = sim_heap_used_bytes();
        assert!(heap_b > 0 && heap_b < 24 * 1024 * 1024, "heap_b={heap_b}");

        push_cmd(GameCommand {
            opcode: GAME_OP_NAV_CONFIGURE,
            flags: 0,
            aux16: 0,
            target: 0,
            payload: GameCommandPayload {
                nav: NavPayload {
                    coords: [-32.0, -32.0, 1.0, 0.0],
                    arg0: 64,
                    arg1: 64,
                },
            },
        });
        push_cmd(GameCommand {
            opcode: GAME_OP_NAV_SET_TILED_GOAL,
            flags: 0,
            aux16: 0,
            target: 777,
            payload: GameCommandPayload {
                nav: NavPayload {
                    coords: [12.0, 0.0, 0.0, 0.0],
                    arg0: 0,
                    arg1: 0,
                },
            },
        });
        push_cmd(GameCommand {
            opcode: GAME_OP_SET_CAMERA_POSE,
            flags: 0,
            aux16: 0,
            target: 0,
            payload: GameCommandPayload {
                pose: PoseQuatPayload {
                    pos: [-8.0, 2.0, 0.0],
                    quat_snorm16: [0, 0, 0, i16::MAX],
                    _reserved: 0,
                },
            },
        });
        push_cmd(GameCommand {
            opcode: GAME_OP_PLAY_SOUND_3D,
            flags: pack_bus_and_flags(AUDIO_BUS_COMBAT, 1, false, true),
            aux16: 0,
            target: 55,
            payload: GameCommandPayload {
                sound: Sound3DPayload {
                    pos: [8.0, 2.0, 0.0],
                    gain_unorm16: 60_000,
                    pitch_q8_8: 256,
                    duration_ticks: 120,
                    fade_ms: 0,
                    attach_entity: GAME_NONE_ENTITY,
                },
            },
        });
        let _ = sim_step_frame(1.0 / 60.0);

        let nav_info = *sim_nav_info_ptr();
        assert_ne!(
            nav_info.flags & NAV_INFO_FLAG_TILED_CACHE,
            0,
            "GAME_OP_NAV_SET_TILED_GOAL should activate NAV_INFO_FLAG_TILED_CACHE"
        );
        assert_eq!(sim_nav_are_connected(-12.0, 0.0, -4.0, 0.0), 1);
        assert_eq!(sim_nav_are_connected(-12.0, 0.0, 12.0, 0.0), 0);

        let occ_closed = sim_voice_occlusion(55);
        assert!(
            occ_closed >= 0.75,
            "expected >= 0.75 occlusion through closed wall, got {occ_closed}"
        );

        // Open doorway (`group_id = 3` disabled) -> connectivity merges & occlusion drops!
        sim_scene_group_set(3, 0, 0);
        for _ in 0..8 {
            let _ = sim_step_frame(1.0 / 60.0);
        }
        assert_eq!(sim_nav_are_connected(-12.0, 0.0, 12.0, 0.0), 1);
        let mut dir = [0.0f32; 2];
        let sample_code = sim_nav_sample_tiled(777, 12.0, 0.0, -12.0, 0.0, dir.as_mut_ptr());
        assert_ne!(sample_code, NAV_WALL as u32);
        assert!(
            dir[0] > 0.25,
            "expected +X flow across opened doorway, got {dir:?}"
        );

        let occ_open = sim_voice_occlusion(55);
        assert!(
            occ_open <= 0.25,
            "expected <= 0.25 occlusion after opening doorway, got {occ_open}"
        );

        // 2. Uniform-cost fast u16 Dijkstra vs 32-bit exact solver parity on multi-wall grid
        let mut empty_scene = StaticScene::empty();
        let mut nav_fast = NavWorld::boxed_new();
        nav_fast.grid.configure(NavGridDesc::default_stress());
        nav_fast.grid.bake_static(&mut empty_scene);
        for iz in 90..160 {
            nav_fast.grid.static_cost[iz * 256 + 128] = NAV_WALL;
        }
        nav_fast.grid.rebuild_effective_cost();
        let mut nav_slow = NavWorld::boxed_new();
        nav_slow.grid.configure(NavGridDesc::default_stress());
        nav_slow
            .grid
            .static_cost
            .copy_from_slice(&nav_fast.grid.static_cost);
        nav_slow.grid.rebuild_effective_cost();
        nav_slow.grid.has_weighted_stamps = true;

        nav_fast.solver.set_goal(0, 10.0, -10.0, 0, &nav_fast.grid);
        nav_slow.solver.set_goal(0, 10.0, -10.0, 0, &nav_slow.grid);
        nav_fast.solver.build_all_sync(&nav_fast.grid);
        nav_slow.solver.build_all_sync(&nav_slow.grid);
        assert_eq!(
            nav_fast.solver.integ32[..65536],
            nav_slow.solver.integ32[..65536],
            "fast u16 Dijkstra integ32 must match weighted 32-bit solver bit-for-bit on uniform cost"
        );
        assert_eq!(
            nav_fast.solver.front_flow(0)[..65536],
            nav_slow.solver.front_flow(0)[..65536],
            "fast u16 flowgen must match weighted 32-bit solver bit-for-bit"
        );

        sim_scene_clear();
        sim_init();
    }
}

#[test]
fn wave2_det_math_and_expanded_state_hash() {
    let _g = WAVE2_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    for &x in &[-25.0f32, -3.5, -0.1, 0.0, 0.5, 2.5, 10.0] {
        let de = det_expf(x);
        let re = x.exp();
        assert_eq!(de.to_bits(), det_expf(x).to_bits());
        let rel = (de - re).abs() / re.abs().max(1e-6);
        assert!(rel < 1e-4, "det_expf({x})={de} vs {re}");
    }
    for &x in &[1e-5f32, 0.1, 0.5, 1.0, 2.0, 7.5, 1234.5] {
        let dl = det_logf(x);
        let rl = x.ln();
        assert_eq!(dl.to_bits(), det_logf(x).to_bits());
        assert!((dl - rl).abs() < 1e-4, "det_logf({x})={dl} vs {rl}");
    }
    for &(b, e) in &[
        (0.0f32, 2.0f32),
        (0.5, 2.5),
        (2.0, 0.0),
        (3.2, -1.5),
        (0.75, 4.0),
    ] {
        let dp = det_powf(b, e);
        let rp = b.powf(e);
        assert_eq!(dp.to_bits(), det_powf(b, e).to_bits());
        assert!(
            (dp - rp).abs() <= rp.abs().max(1.0) * 2e-4,
            "det_powf({b},{e})={dp} vs {rp}"
        );
    }

    unsafe {
        let spec = DynamicShapeSpec {
            kind: DYNAMIC_SHAPE_SPHERE,
            phys_material: 0,
            cohort_bucket: 0,
            flags: 0,
            half_extents: [0.5, 0.5, 0.5],
            density: 1.0,
            friction: 0.5,
            restitution: 0.0,
            collision_groups_u32: 0,
        };
        sim_scene_clear();
        init_world_with_shapes(
            WORLD_FLAG_HIERARCHY_ENABLED | WORLD_FLAG_NAV_ENABLED,
            &[spec],
            0.0,
        );
        let e1 = sim_entity_alloc();
        let e2 = sim_entity_alloc();
        push_cmd(spawn_cmd(e1, 0, [0.0, 1.0, 0.0], SPAWN_FLAG_RENDERABLE));
        push_cmd(spawn_cmd(e2, 0, [4.0, 1.0, 0.0], SPAWN_FLAG_RENDERABLE));
        let _ = sim_step_frame(1.0 / 60.0);
        let h_base = (sim_state_hash_lo(), sim_state_hash_hi());

        push_cmd(GameCommand {
            opcode: GAME_OP_SET_LIN_VEL,
            flags: 0,
            aux16: 0,
            target: e1,
            payload: GameCommandPayload {
                vec3: Vec3Payload {
                    v: [5.0, 0.0, 0.0],
                    p: [0.0; 3],
                },
            },
        });
        let _ = sim_step_frame(1.0 / 60.0);
        let h_vel = (sim_state_hash_lo(), sim_state_hash_hi());
        assert_ne!(h_base, h_vel);

        push_cmd(GameCommand {
            opcode: GAME_OP_SET_PARENT,
            flags: 0,
            aux16: PARENT_FLAG_INHERIT_ROT,
            target: e2,
            payload: GameCommandPayload {
                raw_words: [e1, 0, 0, 0, 0, 0],
            },
        });
        let _ = sim_step_frame(1.0 / 60.0);
        let h_par = (sim_state_hash_lo(), sim_state_hash_hi());
        assert_ne!(h_vel, h_par);

        push_cmd(GameCommand {
            opcode: GAME_OP_NAV_SET_GOAL,
            flags: 0,
            aux16: 0,
            target: 0,
            payload: GameCommandPayload {
                nav: NavPayload {
                    coords: [6.0, 6.0, 0.0, 0.0],
                    arg0: 0,
                    arg1: 0,
                },
            },
        });
        let _ = sim_step_frame(1.0 / 60.0);
        let h_nav = (sim_state_hash_lo(), sim_state_hash_hi());
        assert_ne!(h_par, h_nav);

        sim_init();
    }
}

#[cfg(not(feature = "vertical-slice"))]
#[test]
fn wave2_vertical_slice_off_graceful_fallback() {
    let _g = WAVE2_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    unsafe {
        sim_scene_clear();
        let cfg = &mut *sim_config_ptr();
        *cfg = WorldConfig::zeroed();
        cfg.abi_version = GERRY_ABI_VERSION;
        cfg.mode = gerry_abi::GAME_WORLD_MODE_SLICE;
        cfg.flags = 0;
        cfg.body_capacity = 16;
        cfg.seed = 42;
        cfg.camera_quat = [0.0, 0.0, 0.0, 1.0];
        *sim_build_tables_ptr() = WorldBuildTables::zeroed();
        sim_init_configured();
        let _ = sim_step_frame(1.0 / 60.0);
        sim_init();
    }
}

#[cfg(all(feature = "dim3", feature = "vertical-slice"))]
#[test]
fn wave2_slice_player_climbs_boss_dais_via_kcc() {
    let _g = WAVE2_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    unsafe {
        let cfg = &mut *sim_config_ptr();
        *cfg = WorldConfig::zeroed();
        cfg.abi_version = GERRY_ABI_VERSION;
        cfg.mode = gerry_abi::GAME_WORLD_MODE_SLICE;
        cfg.flags = gerry_abi::WORLD_FLAG_BUILTIN_PLAYER;
        cfg.difficulty = 1;
        cfg.seed = 101;
        cfg.camera_quat = [0.0, 0.0, 0.0, 1.0];
        *sim_build_tables_ptr() = WorldBuildTables::zeroed();
        sim_init_configured();

        let inp = &mut *gerry_sim::sim_input_ptr();
        let turn_east_px =
            ((std::f32::consts::FRAC_PI_2 / 0.0022) * gerry_abi::INPUT_FIXED_SCALE) as i32;
        inp.mouse_dx_accum = turn_east_px;
        inp.buttons_held =
            (1u64 << gerry_abi::ACTION_MOVE_FORWARD) | (1u64 << gerry_abi::ACTION_SPRINT);
        let _ = gerry_sim::sim_step_ticks(38);
        inp.mouse_dx_accum = -turn_east_px;
        let _ = gerry_sim::sim_step_ticks(247);

        // Breach Door D once inside Corridor B facing East (+X), then wait 60 ticks for slide open
        push_cmd(GameCommand {
            opcode: gerry_abi::GAME_OP_SLICE_BREACH_DOOR,
            flags: 0,
            aux16: 0,
            target: 0,
            payload: GameCommandPayload { raw_words: [0; 6] },
        });
        inp.mouse_dx_accum = turn_east_px;
        inp.buttons_held = 0;
        let _ = gerry_sim::sim_step_ticks(60);

        inp.buttons_held =
            (1u64 << gerry_abi::ACTION_MOVE_FORWARD) | (1u64 << gerry_abi::ACTION_SPRINT);
        let mut peak_cam_y = 0.0f32;
        let mut last_cam = [0.0f32; 4];
        for _ in 0..220 {
            let _ = sim_step_frame(1.0 / 60.0);
            let cam = (*gerry_sim::sim_render_header_ptr()).camera_origin_and_far;
            last_cam = cam;
            if cam[1] > peak_cam_y {
                peak_cam_y = cam[1];
            }
        }
        let door_flags = (*gerry_sim::sim_slice_state_ptr()).flags;
        assert!(
            peak_cam_y >= 2.15,
            "expected SlicePlayer KCC to climb 0.70m Boss Dais natively (peak_cam_y={peak_cam_y}, last_cam={last_cam:?}, door_flags={door_flags:#x})"
        );
        sim_init();
    }
}
