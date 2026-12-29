//! Integration tests for C-ABI `sim_nav_*`, `NavWorld` lazy allocation in Stress mode,
//! `sim_scene_group_set` dirty-AABB sync, `on_entity_freed`, arena `mark/rewind`, and cross-config golden hash.

use gerry_abi::{
    gcol_compute_blob_hash, GcolBox, GcolHeader, GcolMaterial, GcolSectionEntry, GcolShape,
    GCOL_FLAG_DIM2, GCOL_HEADER_BYTES, GCOL_MAGIC, GCOL_MAT_FLAG_ENCLOSURE_WALL, GCOL_SHAPE_BOX,
    GCOL_SHAPE_FLAG_ACOUSTIC, GCOL_SHAPE_FLAG_AXIS_ALIGNED, GCOL_SHAPE_FLAG_PHYS,
    GCOL_SHAPE_FLAG_TOGGLEABLE, GCOL_STATUS_OK, GCOL_TAG_BOXS, GCOL_TAG_MATL, GCOL_TAG_SHAP,
    GCOL_VERSION_MAJOR, NAV_DEBUG_LAYER_COST, NAV_DEBUG_LAYER_FLOW, NAV_DEBUG_LAYER_INTEG,
    NAV_DEBUG_LAYER_OVERLAY, NAV_INFO_MAGIC, NAV_MAX_CELLS, NAV_SAMPLE_AT_GOAL,
    NAV_SAMPLE_UNREACHED, NAV_SAMPLE_WALL, NAV_WALL,
};
use gerry_sim::{
    sim_active_bucket_count, sim_frame_arena_used_bytes, sim_init, sim_nav_assign,
    sim_nav_assign_bucket, sim_nav_configure, sim_nav_debug_layer_ptr, sim_nav_goal_add,
    sim_nav_info_ptr, sim_nav_release, sim_nav_sample, sim_nav_sample_batch, sim_nav_set_avoidance,
    sim_nav_set_goal, sim_nav_stamp_circle, sim_nav_stats_ptr, sim_nav_unstamp, sim_scene_clear,
    sim_scene_commit, sim_scene_group_set, sim_scene_stage_alloc, sim_step_frame,
    sim_visible_instance_count,
};
use std::sync::Mutex;

static NAV_ABI_LOCK: Mutex<()> = Mutex::new(());

fn pod_bytes<T: Copy>(val: &T) -> &[u8] {
    unsafe {
        core::slice::from_raw_parts((val as *const T) as *const u8, core::mem::size_of::<T>())
    }
}

fn align16(v: usize) -> usize {
    (v + 15) & !15
}

fn build_door_room_gcol() -> Vec<u8> {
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
        restitution_u8: 25,
        mat_flags: GCOL_MAT_FLAG_ENCLOSURE_WALL,
        surface_class: 2,
        _reserved: 0,
    };
    // Door barrier across X = 0 blocking X = -8 -> X = +8 when enabled (`group_id = 3`)
    let door = GcolBox {
        center: [0.0, 1.0, 0.0],
        half_extents: [0.8, 1.0, 10.0],
        quat_xyzw: [0.0, 0.0, 0.0, 1.0],
        angle_rad: 0.0,
        _reserved: 0,
    };
    let s_door = GcolShape {
        name_hash: 5,
        kind: GCOL_SHAPE_BOX,
        material_id: 0,
        flags: GCOL_SHAPE_FLAG_PHYS
            | GCOL_SHAPE_FLAG_ACOUSTIC
            | GCOL_SHAPE_FLAG_AXIS_ALIGNED
            | GCOL_SHAPE_FLAG_TOGGLEABLE,
        group_id: 3,
        box_ref: 0,
        aabb_min: [-0.8, 0.0, -10.0],
        aabb_max: [0.8, 2.0, 10.0],
        ..GcolShape::zeroed()
    };

    let dir_start = GCOL_HEADER_BYTES;
    let dir_bytes = 3 * GcolSectionEntry::SIZE;
    let off_matl = align16(dir_start + dir_bytes);
    let off_shap = align16(off_matl + GcolMaterial::SIZE);
    let off_boxs = align16(off_shap + GcolShape::SIZE);
    let total = align16(off_boxs + GcolBox::SIZE);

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
            size: GcolShape::SIZE as u32,
            count: 1,
        },
        GcolSectionEntry {
            tag: GCOL_TAG_BOXS,
            offset: off_boxs as u32,
            size: GcolBox::SIZE as u32,
            count: 1,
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
        shape_count: 1,
        world_aabb_min: [-32.0, -2.0, -32.0],
        world_aabb_max: [32.0, 8.0, 32.0],
        payload_hash: 0,
        cook_info: 0,
        _reserved: 0,
    };

    let mut blob = vec![0u8; total];
    blob[..GCOL_HEADER_BYTES].copy_from_slice(pod_bytes(&hdr));
    for (i, e) in entries.iter().enumerate() {
        let off = dir_start + i * GcolSectionEntry::SIZE;
        blob[off..off + GcolSectionEntry::SIZE].copy_from_slice(pod_bytes(e));
    }
    blob[off_matl..off_matl + GcolMaterial::SIZE].copy_from_slice(pod_bytes(&mat));
    blob[off_shap..off_shap + GcolShape::SIZE].copy_from_slice(pod_bytes(&s_door));
    blob[off_boxs..off_boxs + GcolBox::SIZE].copy_from_slice(pod_bytes(&door));
    let h = gcol_compute_blob_hash(&blob);
    blob[48..56].copy_from_slice(&h.to_le_bytes());
    blob
}

#[test]
fn stress_mode_keeps_nav_unallocated_and_c_abi_nav_lifecycle_works() {
    let _g = NAV_ABI_LOCK.lock().unwrap();
    sim_scene_clear();
    sim_init();

    // Stress default pays zero heap/bss cost for nav until explicitly configured
    let mut dir = [9.0f32; 2];
    assert_eq!(
        sim_nav_sample(0, 0.0, 0.0, dir.as_mut_ptr()),
        NAV_SAMPLE_UNREACHED
    );
    assert_eq!(unsafe { (*sim_nav_info_ptr()).magic }, 0);

    // Lazily allocate 64x64 nav slice via C-ABI
    assert_eq!(sim_nav_configure(-32.0, -32.0, 1.0, 64, 64), 0);
    let info = unsafe { *sim_nav_info_ptr() };
    assert_eq!(info.magic, NAV_INFO_MAGIC);
    assert_eq!(info.w, 64);
    assert_eq!(info.h, 64);

    assert_eq!(sim_nav_set_goal(0, 0.0, 0.0, 0), 0);
    assert_eq!(sim_nav_goal_add(0, 2.0, 0.0), 0);
    sim_nav_assign(10_000, 1024, 0, 60);
    sim_nav_assign_bucket(8, 0, 6.0);
    sim_nav_set_avoidance(38.0, 4096, 1);

    // Multi-substep 50 ms dt frame: arena must rewind cleanly between nav & cull!
    for _ in 0..4 {
        let _ = sim_step_frame(0.050);
    }
    assert!(sim_visible_instance_count() > 0);
    assert!(sim_active_bucket_count() > 0);
    assert!(sim_frame_arena_used_bytes() < 262_144);

    let stats = unsafe { *sim_nav_stats_ptr() };
    assert!(stats.tick >= 12);

    assert_eq!(
        sim_nav_sample(0, 0.0, 0.0, dir.as_mut_ptr()),
        NAV_SAMPLE_AT_GOAL
    );
    assert_eq!(
        sim_nav_sample(0, 200.0, 200.0, dir.as_mut_ptr()),
        NAV_SAMPLE_WALL
    );

    let coords = [0.0f32, 0.0, 8.0, 0.0, -8.0, 0.0];
    let mut batch_out = [0.0f32; 6];
    assert_eq!(
        sim_nav_sample_batch(0, coords.as_ptr(), 3, batch_out.as_mut_ptr()),
        3
    );

    // Stamps + debug layers
    sim_nav_stamp_circle(42, 8.0, 0.0, 1.5, NAV_WALL as u32);
    let _ = sim_step_frame(1.0 / 60.0);
    assert_eq!(
        sim_nav_sample(0, 8.0, 0.0, dir.as_mut_ptr()),
        NAV_SAMPLE_WALL
    );
    sim_nav_unstamp(42);
    let _ = sim_step_frame(1.0 / 60.0);

    for layer in [
        NAV_DEBUG_LAYER_COST,
        NAV_DEBUG_LAYER_FLOW,
        NAV_DEBUG_LAYER_INTEG,
        NAV_DEBUG_LAYER_OVERLAY,
    ] {
        let p = sim_nav_debug_layer_ptr(0, layer);
        assert!(!p.is_null());
        let slice = unsafe { core::slice::from_raw_parts(p, 64 * 64) };
        assert_eq!(slice.len(), 64 * 64);
        const { assert!(NAV_MAX_CELLS >= 64 * 64) };
    }

    sim_nav_release(0);
    // Subsequent bare `sim_init()` resets cleanly without stale nav
    sim_init();
    assert_eq!(unsafe { (*sim_nav_info_ptr()).magic }, 0);
}

#[test]
fn nav_smooth_flow_and_info_flags_integration() {
    let _g = NAV_ABI_LOCK.lock().unwrap();
    sim_scene_clear();
    sim_init();

    assert_eq!(sim_nav_configure(-32.0, -32.0, 1.0, 64, 64), 0);
    assert_eq!(sim_nav_set_goal(0, 12.0, 4.0, 0), 0);
    // Before stepping, building bit 4 is set
    let info0 = unsafe { *sim_nav_info_ptr() };
    assert_ne!(info0.flags & (1 << 4), 0);

    let _ = sim_step_frame(0.050);
    let info1 = unsafe { *sim_nav_info_ptr() };
    assert_ne!(info1.flags & 1, 0, "slot 0 ready bit 0 should be set");
    assert_eq!(
        info1.flags & (1 << 4),
        0,
        "slot 0 building bit 4 should clear"
    );
    assert_eq!(info1.flags & (1 << 8), 0, "no overflow expected");
    assert_eq!(info1.flags & (1 << 9), 0, "goal should be reachable");

    let stats = unsafe { *sim_nav_stats_ptr() };
    assert_eq!(stats._reserved[0], 0);
}

#[test]
fn nav_syncs_scene_door_group_toggle_via_dirty_aabb() {
    let _g = NAV_ABI_LOCK.lock().unwrap();
    let blob = build_door_room_gcol();
    let ptr = sim_scene_stage_alloc(blob.len() as u32);
    assert!(!ptr.is_null());
    unsafe {
        core::ptr::copy_nonoverlapping(blob.as_ptr(), ptr, blob.len());
    }
    assert_eq!(sim_scene_commit(blob.len() as u32), GCOL_STATUS_OK);
    sim_init();

    assert_eq!(sim_nav_configure(-32.0, -32.0, 1.0, 64, 64), 0);
    assert_eq!(sim_nav_set_goal(0, 8.0, 0.0, 0), 0);
    let _ = sim_step_frame(1.0 / 60.0);

    let mut dir = [0.0f32; 2];
    assert_eq!(
        sim_nav_sample(0, 0.0, 0.0, dir.as_mut_ptr()),
        NAV_SAMPLE_WALL
    );

    let hash_before = unsafe {
        let i = *sim_nav_info_ptr();
        ((i.grid_hash_hi as u64) << 32) | (i.grid_hash_lo as u64)
    };
    sim_scene_group_set(3, 0, 0);
    let hash_after = unsafe {
        let i = *sim_nav_info_ptr();
        ((i.grid_hash_hi as u64) << 32) | (i.grid_hash_lo as u64)
    };
    assert_ne!(hash_before, hash_after);

    let _ = sim_step_frame(1.0 / 60.0);
    assert_ne!(
        sim_nav_sample(0, 0.0, 0.0, dir.as_mut_ptr()),
        NAV_SAMPLE_WALL
    );

    sim_scene_clear();
    sim_init();
}

#[cfg(all(feature = "dim2", not(feature = "dim3")))]
#[test]
fn dim2_nav_avoid_focus_tracks_xy_camera_and_door_toggle() {
    use gerry_abi::{
        GameCommand, NavPayload, Vec3Payload, GAME_OP_NAV_ASSIGN, GAME_OP_NAV_CONFIGURE,
        GAME_OP_NAV_SET_AVOIDANCE, GAME_OP_NAV_SET_GOAL, GAME_OP_SET_CAMERA_POSE,
        GAME_OP_SPAWN_LIGHT, GAME_WORLD_MODE_EMPTY, GERRY_ABI_VERSION, SPAWN_FLAG_TIER_B,
        WORLD_FLAG_NAV_ENABLED,
    };
    use gerry_sim::{sim_cmd_ptr, sim_config_ptr, sim_entity_alloc, sim_init_configured};

    let _guard = NAV_ABI_LOCK.lock().unwrap();
    sim_scene_clear();
    sim_init();

    // Build a DIM2 GCOL vertical barrier at X=0 spanning Y in [20..30] (far from Z=0!).
    let mat = GcolMaterial {
        name_hash: 1,
        absorption_u16: 50_000,
        tau_mm: 0,
        friction_u8: 75,
        restitution_u8: 25,
        mat_flags: GCOL_MAT_FLAG_ENCLOSURE_WALL,
        surface_class: 2,
        _reserved: 0,
    };
    let door = GcolBox {
        center: [0.0, 25.0, 0.0],
        half_extents: [0.8, 5.0, 0.5],
        quat_xyzw: [0.0, 0.0, 0.0, 1.0],
        angle_rad: 0.0,
        _reserved: 0,
    };
    let s_door = GcolShape {
        name_hash: 55,
        kind: GCOL_SHAPE_BOX,
        material_id: 0,
        flags: GCOL_SHAPE_FLAG_PHYS
            | GCOL_SHAPE_FLAG_ACOUSTIC
            | GCOL_SHAPE_FLAG_AXIS_ALIGNED
            | GCOL_SHAPE_FLAG_TOGGLEABLE,
        group_id: 3,
        box_ref: 0,
        aabb_min: [-0.8, 20.0, -0.5],
        aabb_max: [0.8, 30.0, 0.5],
        ..GcolShape::zeroed()
    };
    let dir_start = GCOL_HEADER_BYTES;
    let dir_bytes = 3 * GcolSectionEntry::SIZE;
    let off_matl = align16(dir_start + dir_bytes);
    let off_shap = align16(off_matl + GcolMaterial::SIZE);
    let off_boxs = align16(off_shap + GcolShape::SIZE);
    let total = align16(off_boxs + GcolBox::SIZE);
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
            size: GcolShape::SIZE as u32,
            count: 1,
        },
        GcolSectionEntry {
            tag: GCOL_TAG_BOXS,
            offset: off_boxs as u32,
            size: GcolBox::SIZE as u32,
            count: 1,
        },
    ];
    let hdr = GcolHeader {
        magic: GCOL_MAGIC,
        version_major: GCOL_VERSION_MAJOR,
        version_minor: 0,
        flags: GCOL_FLAG_DIM2,
        section_count: 3,
        header_bytes: GCOL_HEADER_BYTES as u16,
        total_bytes: total as u32,
        shape_count: 1,
        world_aabb_min: [-32.0, 0.0, -2.0],
        world_aabb_max: [32.0, 48.0, 2.0],
        payload_hash: 0,
        cook_info: 0,
        _reserved: 0,
    };
    let mut gcol = vec![0u8; total];
    gcol[..GCOL_HEADER_BYTES].copy_from_slice(pod_bytes(&hdr));
    for (i, e) in entries.iter().enumerate() {
        let off = dir_start + i * GcolSectionEntry::SIZE;
        gcol[off..off + GcolSectionEntry::SIZE].copy_from_slice(pod_bytes(e));
    }
    gcol[off_matl..off_matl + GcolMaterial::SIZE].copy_from_slice(pod_bytes(&mat));
    gcol[off_shap..off_shap + GcolShape::SIZE].copy_from_slice(pod_bytes(&s_door));
    gcol[off_boxs..off_boxs + GcolBox::SIZE].copy_from_slice(pod_bytes(&door));
    let h = gcol_compute_blob_hash(&gcol);
    gcol[48..56].copy_from_slice(&h.to_le_bytes());

    let ptr = sim_scene_stage_alloc(gcol.len() as u32);
    assert!(!ptr.is_null());
    unsafe { core::ptr::copy_nonoverlapping(gcol.as_ptr(), ptr, gcol.len()) };
    assert_eq!(sim_scene_commit(gcol.len() as u32), GCOL_STATUS_OK);

    // Configure an empty world with navigation enabled (consumes the committed GCOL scene).
    unsafe {
        let cfg = &mut *sim_config_ptr();
        *cfg = core::mem::zeroed();
        cfg.abi_version = GERRY_ABI_VERSION;
        cfg.mode = GAME_WORLD_MODE_EMPTY;
        cfg.flags = WORLD_FLAG_NAV_ENABLED;
        cfg.body_capacity = 64;
        cfg.light_capacity = 128;
        cfg.gravity = [0.0, -9.81, 0.0];
        cfg.seed = 7;
    }
    sim_init_configured();

    // Spawn 1 Tier-B entity near (4.0, 25.0) in XY and set camera at (4.0, 25.0, 0.0).
    let eid = sim_entity_alloc();
    assert_ne!(eid, u32::MAX);
    unsafe {
        let buf = &mut *sim_cmd_ptr();
        buf.header.magic = gerry_abi::GAME_CMD_MAGIC;
        buf.header.abi_version = GERRY_ABI_VERSION;
        buf.header.capacity = gerry_abi::GAME_CMD_CAPACITY as u32;
        buf.header.count = 6;

        let mut c0: GameCommand = core::mem::zeroed();
        c0.opcode = GAME_OP_SPAWN_LIGHT;
        c0.aux16 = 1; // Tier-B crowd entity (`mask_tier_b_crowd`)
        c0.target = eid;
        c0.payload.spawn.pos = [4.0, 25.0, 0.0];
        c0.payload.spawn.spawn_flags = SPAWN_FLAG_TIER_B;
        buf.slots[0] = c0;

        let mut c1: GameCommand = core::mem::zeroed();
        c1.opcode = GAME_OP_SET_CAMERA_POSE;
        c1.payload.vec3 = Vec3Payload {
            v: [4.0, 25.0, 0.0],
            p: [0.0; 3],
        };
        buf.slots[1] = c1;

        let mut c2: GameCommand = core::mem::zeroed();
        c2.opcode = GAME_OP_NAV_CONFIGURE;
        c2.payload.nav = NavPayload {
            coords: [-32.0, 0.0, 1.0, 0.0],
            arg0: 64,
            arg1: 48,
        };
        buf.slots[2] = c2;

        let mut c3: GameCommand = core::mem::zeroed();
        c3.opcode = GAME_OP_NAV_SET_GOAL;
        c3.payload.nav = NavPayload {
            coords: [12.0, 25.0, 0.0, 0.0],
            arg0: 0,
            arg1: 0,
        };
        buf.slots[3] = c3;

        let mut c4: GameCommand = core::mem::zeroed();
        c4.opcode = GAME_OP_NAV_ASSIGN;
        c4.target = eid;
        c4.payload.nav = NavPayload {
            coords: [0.0, 0.0, 0.0, 2.0],
            arg0: 0,
            arg1: 0,
        };
        buf.slots[4] = c4;

        let mut c5: GameCommand = core::mem::zeroed();
        c5.opcode = GAME_OP_NAV_SET_AVOIDANCE;
        c5.payload.nav = NavPayload {
            coords: [4.0, 25.0, 6.0, 0.0],
            arg0: 32,
            arg1: 1,
        };
        buf.slots[5] = c5;
    }

    let _ = sim_step_frame(1.0 / 60.0);
    // Also call C-ABI `sim_nav_set_avoidance` after camera moved to XY (4, 25) while Z=0.
    sim_nav_set_avoidance(6.0, 32, 1);
    let _ = sim_step_frame(1.0 / 60.0);

    let stats = unsafe { *sim_nav_stats_ptr() };
    assert!(
        stats.near_agents >= 1,
        "DIM2 avoidance focus must track camera XY (y=25), not XZ (z=0); near_agents={}",
        stats.near_agents
    );

    let mut dir = [0.0f32; 2];
    assert_eq!(
        sim_nav_sample(0, 0.0, 25.0, dir.as_mut_ptr()),
        NAV_SAMPLE_WALL
    );
    sim_scene_group_set(3, 0, 0);
    for _ in 0..4 {
        let _ = sim_step_frame(1.0 / 60.0);
    }
    assert_ne!(
        sim_nav_sample(0, 0.0, 25.0, dir.as_mut_ptr()),
        NAV_SAMPLE_WALL
    );

    sim_scene_clear();
    sim_init();
}
