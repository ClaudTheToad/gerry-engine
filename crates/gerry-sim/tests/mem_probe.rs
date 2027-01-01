//! Counting Global Allocator Memory Probe (`mem_probe`):
//! Verifies ZERO steady-state heap allocations across:
//! 1. GCOL staging buffer drop & repeated `sim_init()` without memory double-peak
//! 2. `StaticScene` acoustic probe & voice scheduling (`AcousticScheduler`)
//! 3. Navigation flow-field slices, `Arena` mark/rewind hash & `simd128` separation (`NavWorld`)
//! 4. S0/G4 Pooled rigid-body activation, `set_shape`, velocity/impulse, `ZeroAllocEventHandler`, deactivation
//! 5. Dynamic `set_static_group_enabled` door toggle waking resting sleeping bodies

use gerry_abi::{
    gcol_compute_blob_hash, AiBudgetConfig, AudioCommandPacket, DynamicShapeSpec, GameCommand,
    GameCommandPayload, GameEventBuffer, GcolBox, GcolHeader, GcolMaterial, GcolSectionEntry,
    GcolShape, JointPayload, PhysicsQueryRequest, PolishBucketLodSpec, PolishCullPolicyPayload,
    PoseQuatPayload, SpawnPayload, Vec3Payload, WorldConfig, AI_AGENT_FLAG_ALERTS_SQUAD,
    AI_AGENT_FLAG_NAV, AI_AGENT_FLAG_USES_ATTACK_TOKENS, AI_BRAIN_BEHAVIOR_TREE, AI_LOD_FULL,
    AI_QUALITY_BALANCED, AI_RELATION_HOSTILE, AI_TACTICAL_QUERY_COVER, AUDIO_BUS_COMBAT,
    AUDIO_WASM_INBOX_CAPACITY, DYNAMIC_SHAPE_BOX, DYNAMIC_SHAPE_SPHERE, FEATURE_POLISH,
    GAME_CMD_CAPACITY, GAME_CMD_MAGIC, GAME_NONE_ENTITY, GAME_OP_CHAR_CREATE, GAME_OP_CHAR_MOVE,
    GAME_OP_JOINT_CREATE, GAME_OP_JOINT_SET_MOTOR, GAME_OP_POLISH_SET_BUCKET_LOD_SPEC,
    GAME_OP_POLISH_SET_CULL_POLICY, GAME_OP_SET_LOCAL_POSE, GAME_OP_SET_PARENT,
    GAME_WORLD_MODE_EMPTY, GCOL_FLAG_DIM2, GCOL_HEADER_BYTES, GCOL_MAGIC,
    GCOL_MAT_FLAG_ENCLOSURE_WALL, GCOL_SHAPE_BOX, GCOL_SHAPE_FLAG_ACOUSTIC,
    GCOL_SHAPE_FLAG_AXIS_ALIGNED, GCOL_SHAPE_FLAG_PHYS, GCOL_SHAPE_FLAG_TOGGLEABLE, GCOL_STATUS_OK,
    GCOL_TAG_BOXS, GCOL_TAG_MATL, GCOL_TAG_SHAP, GCOL_VERSION_MAJOR, GERRY_ABI_VERSION,
    JOINT_FLAG_MOTOR_ENABLED, JOINT_KIND_REVOLUTE, PARENT_FLAG_INHERIT_ROT,
    PARENT_FLAG_INHERIT_SCALE, PHYSICS_QUERY_BOX_CAST, PHYSICS_QUERY_CAPSULE_CAST,
    PHYSICS_QUERY_POINT_PROJECT, PHYSICS_QUERY_RAY_ANY, PHYSICS_QUERY_RAY_CLOSEST,
    PHYSICS_QUERY_SPHERE_CAST, PHYSICS_QUERY_SPHERE_OVERLAP, POLISH_COMPILE_STAGE_MESH_LOAD,
    POLISH_CULL_POLICY_FLAG_PER_ENTITY_LOD, POLISH_CULL_POLICY_FLAG_SUBPIXEL,
    PQ_FLAG_INCLUDE_SENSORS, PQ_FLAG_SOLID, SHAPE_FLAG_KINEMATIC_POS, SPAWN_FLAG_RENDERABLE,
    WORLD_FLAG_AI_ENABLED, WORLD_FLAG_HIERARCHY_ENABLED, WORLD_FLAG_NAV_ENABLED,
    WORLD_FLAG_POLISH_ENABLED,
};
use gerry_polish::PolishWorld;
use gerry_sim::acoustics::AcousticScheduler;
use gerry_sim::ai::AiWorld;
use gerry_sim::aosoa::AoSoAWorld;
use gerry_sim::arena::FrameBumpArena;
use gerry_sim::entities::EntityRegistry;
use gerry_sim::nav::grid::NavGridDesc;
use gerry_sim::nav::NavWorld;
use gerry_sim::physics::{
    build_static_scene_boxes, DefaultPhysicsBackend, PhysicsBackend, PhysicsCollisionEvent,
};
use gerry_sim::static_scene::StaticScene;
use gerry_sim::{
    polish_boot_advance, polish_cmd_ring_host_ptr, polish_record_compile_stage,
    polish_record_frame_timing, polish_residency_complete, polish_residency_configure,
    polish_residency_touch_and_plan, polish_snapshot_host_ptr, sim_build_tables_ptr,
    sim_char_state, sim_cmd_ptr, sim_config_ptr, sim_entity_alloc, sim_feature_table_len,
    sim_feature_table_ptr, sim_heap_used_bytes, sim_init, sim_init_configured,
    sim_physics_query_exec, sim_physics_query_ptr, sim_physics_raycast, sim_scene_clear,
    sim_scene_commit, sim_scene_stage_alloc, sim_step_frame, sim_voice_occlusion,
};
use glam::Vec3;
use std::alloc::{GlobalAlloc, Layout, System};
use std::sync::atomic::{AtomicUsize, Ordering};

struct CountingAllocator;

static ALLOC_CALLS: AtomicUsize = AtomicUsize::new(0);
static REALLOC_CALLS: AtomicUsize = AtomicUsize::new(0);
static LIVE_BYTES: AtomicUsize = AtomicUsize::new(0);
static PEAK_LIVE_BYTES: AtomicUsize = AtomicUsize::new(0);

#[inline]
fn record_peak(new_live: usize) {
    let mut cur = PEAK_LIVE_BYTES.load(Ordering::Relaxed);
    while new_live > cur {
        match PEAK_LIVE_BYTES.compare_exchange_weak(
            cur,
            new_live,
            Ordering::Relaxed,
            Ordering::Relaxed,
        ) {
            Ok(_) => break,
            Err(actual) => cur = actual,
        }
    }
}

unsafe impl GlobalAlloc for CountingAllocator {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        let ptr = unsafe { System.alloc(layout) };
        if !ptr.is_null() {
            ALLOC_CALLS.fetch_add(1, Ordering::Relaxed);
            let live = LIVE_BYTES.fetch_add(layout.size(), Ordering::Relaxed) + layout.size();
            record_peak(live);
        }
        ptr
    }

    unsafe fn alloc_zeroed(&self, layout: Layout) -> *mut u8 {
        let ptr = unsafe { System.alloc_zeroed(layout) };
        if !ptr.is_null() {
            ALLOC_CALLS.fetch_add(1, Ordering::Relaxed);
            let live = LIVE_BYTES.fetch_add(layout.size(), Ordering::Relaxed) + layout.size();
            record_peak(live);
        }
        ptr
    }

    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        unsafe { System.dealloc(ptr, layout) };
        LIVE_BYTES.fetch_sub(layout.size(), Ordering::Relaxed);
    }

    unsafe fn realloc(&self, ptr: *mut u8, layout: Layout, new_size: usize) -> *mut u8 {
        let new_ptr = unsafe { System.realloc(ptr, layout, new_size) };
        if !new_ptr.is_null() {
            REALLOC_CALLS.fetch_add(1, Ordering::Relaxed);
            let old = layout.size();
            if new_size >= old {
                let diff = new_size - old;
                let live = LIVE_BYTES.fetch_add(diff, Ordering::Relaxed) + diff;
                record_peak(live);
            } else {
                LIVE_BYTES.fetch_sub(old - new_size, Ordering::Relaxed);
            }
        }
        new_ptr
    }
}

#[global_allocator]
static GLOBAL: CountingAllocator = CountingAllocator;

#[derive(Copy, Clone, Debug)]
struct MemSnap {
    allocs: usize,
    reallocs: usize,
    live_bytes: usize,
    peak_live_bytes: usize,
}

#[inline(never)]
fn reset_and_snap() -> MemSnap {
    let live = LIVE_BYTES.load(Ordering::SeqCst);
    PEAK_LIVE_BYTES.store(live, Ordering::SeqCst);
    MemSnap {
        allocs: ALLOC_CALLS.load(Ordering::SeqCst),
        reallocs: REALLOC_CALLS.load(Ordering::SeqCst),
        live_bytes: live,
        peak_live_bytes: live,
    }
}

#[inline(never)]
fn snap() -> MemSnap {
    MemSnap {
        allocs: ALLOC_CALLS.load(Ordering::SeqCst),
        reallocs: REALLOC_CALLS.load(Ordering::SeqCst),
        live_bytes: LIVE_BYTES.load(Ordering::SeqCst),
        peak_live_bytes: PEAK_LIVE_BYTES.load(Ordering::SeqCst),
    }
}

fn pod_bytes<T: Copy>(val: &T) -> &[u8] {
    unsafe {
        core::slice::from_raw_parts((val as *const T) as *const u8, core::mem::size_of::<T>())
    }
}

fn align16(v: usize) -> usize {
    (v + 15) & !15
}

fn make_probe_gcol_blob() -> Vec<u8> {
    let flags = if cfg!(all(feature = "dim2", not(feature = "dim3"))) {
        GCOL_FLAG_DIM2
    } else {
        0
    };
    let mat = GcolMaterial {
        name_hash: 1,
        absorption_u16: 45_000,
        tau_mm: 0,
        friction_u8: 75,
        restitution_u8: 30,
        mat_flags: GCOL_MAT_FLAG_ENCLOSURE_WALL,
        surface_class: 2,
        _reserved: 0,
    };
    let b0 = GcolBox {
        center: [0.0, -1.0, 0.0],
        half_extents: [200.0, 1.0, 200.0],
        quat_xyzw: [0.0, 0.0, 0.0, 1.0],
        angle_rad: 0.0,
        _reserved: 0,
    };
    let b1 = GcolBox {
        center: [0.0, 2.0, 0.0],
        half_extents: [2.0, 2.0, 0.5],
        quat_xyzw: [0.0, 0.0, 0.0, 1.0],
        angle_rad: 0.0,
        _reserved: 0,
    };
    let s0 = GcolShape {
        name_hash: 1,
        kind: GCOL_SHAPE_BOX,
        material_id: 0,
        flags: GCOL_SHAPE_FLAG_PHYS | GCOL_SHAPE_FLAG_ACOUSTIC | GCOL_SHAPE_FLAG_AXIS_ALIGNED,
        box_ref: 0,
        aabb_min: [-200.0, -2.0, -200.0],
        aabb_max: [200.0, 0.0, 200.0],
        ..GcolShape::zeroed()
    };
    let s1 = GcolShape {
        name_hash: 2,
        kind: GCOL_SHAPE_BOX,
        material_id: 0,
        flags: GCOL_SHAPE_FLAG_PHYS
            | GCOL_SHAPE_FLAG_ACOUSTIC
            | GCOL_SHAPE_FLAG_AXIS_ALIGNED
            | GCOL_SHAPE_FLAG_TOGGLEABLE,
        group_id: 3,
        box_ref: 1,
        aabb_min: [-2.0, 0.0, -0.5],
        aabb_max: [2.0, 4.0, 0.5],
        ..GcolShape::zeroed()
    };

    let dir_start = GCOL_HEADER_BYTES;
    let dir_bytes = 3 * GcolSectionEntry::SIZE;
    let off_matl = align16(dir_start + dir_bytes);
    let off_shap = align16(off_matl + GcolMaterial::SIZE);
    let off_boxs = align16(off_shap + 2 * GcolShape::SIZE);
    let total = align16(off_boxs + 2 * GcolBox::SIZE);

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
            size: (2 * GcolShape::SIZE) as u32,
            count: 2,
        },
        GcolSectionEntry {
            tag: GCOL_TAG_BOXS,
            offset: off_boxs as u32,
            size: (2 * GcolBox::SIZE) as u32,
            count: 2,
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
        shape_count: 2,
        world_aabb_min: [-200.0, -2.0, -200.0],
        world_aabb_max: [200.0, 20.0, 200.0],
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
    blob[off_shap..off_shap + GcolShape::SIZE].copy_from_slice(pod_bytes(&s0));
    blob[off_shap + GcolShape::SIZE..off_shap + 2 * GcolShape::SIZE]
        .copy_from_slice(pod_bytes(&s1));
    blob[off_boxs..off_boxs + GcolBox::SIZE].copy_from_slice(pod_bytes(&b0));
    blob[off_boxs + GcolBox::SIZE..off_boxs + 2 * GcolBox::SIZE].copy_from_slice(pod_bytes(&b1));
    let h = gcol_compute_blob_hash(&blob);
    blob[48..56].copy_from_slice(&h.to_le_bytes());
    blob
}

#[test]
fn mem_probe_zero_steady_state_allocations_across_scene_nav_acoustics_and_pool() {
    // 1. GCOL staging buffer drops cleanly + repeated sim_init drops prior world before allocate
    let blob = make_probe_gcol_blob();
    {
        // Warm any one-time std/library lazy initialization before strict leak assertion
        let warmup_ptr = sim_scene_stage_alloc(blob.len() as u32);
        assert!(!warmup_ptr.is_null());
        unsafe {
            core::ptr::copy_nonoverlapping(blob.as_ptr(), warmup_ptr, blob.len());
        }
        assert_eq!(sim_scene_commit(blob.len() as u32), GCOL_STATUS_OK);
        sim_scene_clear();

        let s0 = reset_and_snap();
        let ptr = sim_scene_stage_alloc(blob.len() as u32);
        assert!(!ptr.is_null());
        unsafe {
            core::ptr::copy_nonoverlapping(blob.as_ptr(), ptr, blob.len());
        }
        assert_eq!(sim_scene_commit(blob.len() as u32), GCOL_STATUS_OK);
        sim_scene_clear();
        let s1 = snap();
        assert_eq!(
            s1.live_bytes, s0.live_bytes,
            "sim_scene_clear leaked staging/committed scene bytes: s0={s0:?}, s1={s1:?}"
        );
    }

    {
        sim_scene_clear();
        sim_init();
        let s0 = reset_and_snap();
        sim_init();
        let s1 = snap();
        // Second sim_init() dropped the previous ~11 MiB solver BEFORE allocating the new one
        let net_growth = (s1.live_bytes as isize - s0.live_bytes as isize).unsigned_abs();
        assert!(
            net_growth < 64 * 1024,
            "Repeated sim_init retained extra heap bytes: {net_growth}"
        );
        let peak_delta = s1.peak_live_bytes.saturating_sub(s0.live_bytes);
        assert!(
            peak_delta <= 14 * 1024 * 1024,
            "Repeated sim_init double-peaked! peak_delta={peak_delta}"
        );
    }

    // 2. Initialize standalone backend + AoSoA + Arena + Nav + Acoustics
    let boxes = build_static_scene_boxes();
    let default_scene = StaticScene::from_default_boxes(&boxes);
    let mut aosoa = AoSoAWorld::boxed_initialized();
    let mut arena = FrameBumpArena::boxed_zeroed();
    let mut backend = DefaultPhysicsBackend::new();
    backend.init_static_scene_with_capacity(&default_scene, 256);

    let specs = [
        DynamicShapeSpec {
            kind: DYNAMIC_SHAPE_SPHERE,
            phys_material: 0,
            cohort_bucket: 0,
            flags: 0,
            half_extents: [0.45, 0.45, 0.45],
            density: 1.0,
            friction: 0.5,
            restitution: 0.4,
            collision_groups_u32: 0,
        },
        DynamicShapeSpec {
            kind: DYNAMIC_SHAPE_BOX,
            phys_material: 0,
            cohort_bucket: 1,
            flags: 0,
            half_extents: [0.45, 0.45, 0.45],
            density: 1.5,
            friction: 0.6,
            restitution: 0.2,
            collision_groups_u32: 0,
        },
    ];
    backend.init_dynamic_body_pool(128, &specs);

    // Seed nav + 1024 crowd agents + acoustics + pool warmup before measuring steady state!
    let mut nav = NavWorld::boxed_new();
    let mut mut_scene = default_scene.clone();
    nav.grid.configure(NavGridDesc::default_stress());
    nav.grid.bake_static(&mut mut_scene);
    nav.solver.set_goal(0, 0.0, 0.0, 0, &nav.grid);
    for eid in 512..1536u32 {
        let local = eid - 512;
        let x = ((local % 32) as f32 - 15.5) * 1.4;
        let z = ((local / 32) as f32 - 15.5) * 1.4;
        aosoa.spawn_entity_at(
            eid,
            [x, 0.5, z],
            [0.0, 0.0, 0.0, 1.0],
            1.0,
            0.5,
            [0.0; 3],
            0.0,
            8,
            true,
        );
        aosoa.mask_tier_b_crowd.insert(eid);
        nav.assign_entity(eid, 0, 5.0);
    }

    let mut acoustics = AcousticScheduler::new();
    let mut outbox = [AudioCommandPacket::nop(); AUDIO_WASM_INBOX_CAPACITY];
    acoustics.seed_scene_emitters(&backend, &aosoa, Vec3::ZERO, &mut outbox);

    let mut coll_events: Vec<PhysicsCollisionEvent> = Vec::with_capacity(512);
    // Warm up Rapier active islands, narrowphase pairs, collision handler, nav, and acoustics
    for tick in 0..8u32 {
        for eid in 0..24u32 {
            backend.activate_pooled_body(
                eid,
                (eid & 1) as u16,
                [eid as f32 * 2.0, 1.5, 4.0],
                [0.0, 0.0, 0.0, 1.0],
                true,
                false,
            );
            backend.set_body_velocity(eid, Some([0.0, -5.0, 0.0]), None);
            backend.apply_body_impulse(eid, [0.5, -1.0, 0.0], None);
        }
        backend.step_and_sync_awake(1.0 / 60.0, &mut aosoa);
        backend.drain_collision_events(&mut coll_events);
        coll_events.clear();
        for eid in 0..24u32 {
            backend.deactivate_pooled_body(eid);
        }
        backend.step_and_sync_awake(1.0 / 60.0, &mut aosoa);
        arena.reset();
        nav.step_tick(
            &mut mut_scene,
            &mut aosoa,
            &mut arena,
            tick,
            1.0 / 60.0,
            true,
        );
        acoustics.begin_frame_outbox();
        acoustics.step_60hz_acoustics(
            tick,
            Vec3::ZERO,
            glam::Quat::IDENTITY,
            &backend,
            &aosoa,
            &mut outbox,
        );
    }

    // 3A. Measure steady-state Body Pool mutators (`activate`/`set_shape`/`vel`/`impulse`/`deactivate`):
    // Warm cycle 0 touches `eid 0..8` (populates Rapier's internal `modified_bodies` vec once, freed on next `step()`),
    // then cycles 1..32 allocate EXACTLY 0 times, 0 bytes across 248 invocations!
    for eid in 0..8u32 {
        assert!(backend.activate_pooled_body(
            eid,
            0,
            [eid as f32 * 2.2, 0.6, 8.0],
            [0.0, 0.0, 0.0, 1.0],
            true,
            false
        ));
        assert!(backend.set_body_velocity(eid, Some([0.0, -5.0, 0.0]), None));
        assert!(backend.apply_body_impulse(eid, [0.5, -1.0, 0.0], None));
        assert!(backend.deactivate_pooled_body(eid));
    }
    let p_mut0 = reset_and_snap();
    for cycle in 1..32u32 {
        for eid in 0..8u32 {
            let shape_id = ((cycle + eid) & 1) as u16;
            assert!(backend.activate_pooled_body(
                eid,
                shape_id,
                [eid as f32 * 2.2, 0.6, 8.0],
                [0.0, 0.0, 0.0, 1.0],
                true,
                false,
            ));
            assert!(backend.set_body_velocity(eid, Some([0.0, -5.0, 0.0]), None));
            assert!(backend.apply_body_impulse(eid, [0.5, -1.0, 0.0], None));
            assert!(backend.deactivate_pooled_body(eid));
        }
    }
    let p_mut1 = snap();
    assert_eq!(
        p_mut1.allocs - p_mut0.allocs,
        0,
        "Body pool mutators allocated {} times (p0={p_mut0:?}, p1={p_mut1:?})",
        p_mut1.allocs - p_mut0.allocs
    );
    assert_eq!(p_mut1.reallocs - p_mut0.reallocs, 0);

    let p0 = reset_and_snap();
    for cycle in 0..32u32 {
        for eid in 0..8u32 {
            let shape_id = ((cycle + eid) & 1) as u16;
            assert!(backend.activate_pooled_body(
                eid,
                shape_id,
                [eid as f32 * 2.2, 0.6, 8.0],
                [0.0, 0.0, 0.0, 1.0],
                true,
                false,
            ));
        }
        backend.step_and_sync_awake(1.0 / 60.0, &mut aosoa);
        backend.drain_collision_events(&mut coll_events);
        coll_events.clear();
        for eid in 0..8u32 {
            assert!(backend.deactivate_pooled_body(eid));
        }
        backend.step_and_sync_awake(1.0 / 60.0, &mut aosoa);
    }
    let p1 = snap();
    let pool_net = (p1.live_bytes as isize - p0.live_bytes as isize).unsigned_abs();
    assert!(
        pool_net <= 4096,
        "Body pool cycle leaked steady-state heap: net_bytes={pool_net}, p0={p0:?}, p1={p1:?}"
    );

    // 3B. Measure steady-state Nav + Arena mark/rewind + Acoustics + Group Toggle: 0 allocs!
    let gcol_door_scene = StaticScene::from_gcol(&blob).unwrap();
    backend.init_static_scene_with_capacity(&gcol_door_scene, 32);
    backend.init_dynamic_body_pool(16, &specs);
    backend.activate_pooled_body(0, 0, [0.0, 4.4, 0.0], [0.0, 0.0, 0.0, 1.0], false, false);
    for _ in 0..10 {
        backend.step_and_sync_awake(1.0 / 60.0, &mut aosoa);
    }
    mut_scene = gcol_door_scene;
    nav.grid.bake_static(&mut mut_scene);
    nav.solver.set_goal(0, 10.0, 0.0, 0, &nav.grid);
    nav.step_tick(&mut mut_scene, &mut aosoa, &mut arena, 0, 1.0 / 60.0, true);

    let n0 = reset_and_snap();
    for tick in 1..17u32 {
        if tick == 4 {
            backend.set_static_group_enabled(3, false, 0);
            acoustics.mark_all_dirty();
            nav.on_group_set(backend.static_scene_mut());
        } else if tick == 10 {
            backend.set_static_group_enabled(3, true, 255);
            acoustics.mark_all_dirty();
            nav.on_group_set(backend.static_scene_mut());
        }
        arena.reset();
        nav.step_tick(
            backend.static_scene_mut(),
            &mut aosoa,
            &mut arena,
            tick,
            1.0 / 60.0,
            true,
        );
        acoustics.begin_frame_outbox();
        let tok = (1000 + tick) as u16;
        if let Some(_vid) = acoustics.register_voice(
            tok,
            0,
            AUDIO_BUS_COMBAT,
            3,
            u32::MAX,
            [2.0, 1.5, 0.0],
            0.8,
            0x0100,
            2,
            128,
            tick,
            &backend,
            Vec3::ZERO,
            &mut outbox,
        ) {
            let _ = acoustics.stop_voice(tok, tick, &mut outbox);
        }
        acoustics.step_60hz_acoustics(
            tick,
            Vec3::ZERO,
            glam::Quat::IDENTITY,
            &backend,
            &aosoa,
            &mut outbox,
        );
    }
    let n1 = snap();
    assert_eq!(
        n1.allocs - n0.allocs,
        0,
        "Steady-state nav + acoustics + door toggle allocated {} times!",
        n1.allocs - n0.allocs
    );
    assert_eq!(
        n1.reallocs - n0.reallocs,
        0,
        "Steady-state nav + acoustics + door toggle reallocated {} times!",
        n1.reallocs - n0.reallocs
    );

    // 4. AiWorld + NavWorld + EntityRegistry steady-state: 0 heap allocs / 0 reallocs
    {
        let mut reg = EntityRegistry::boxed_with_pool(128);
        let mut ai = AiWorld::boxed_with_budget(AiBudgetConfig::balanced(), 77);
        let mut ev = Box::new(GameEventBuffer::zeroed());

        backend.init_static_scene_with_capacity(&default_scene, 256);
        backend.init_dynamic_body_pool(128, &specs);
        mut_scene = default_scene.clone();
        nav.reset_in_place();
        nav.grid.configure(NavGridDesc::default_stress());
        nav.grid.bake_static(&mut mut_scene);
        nav.solver.set_goal(0, 0.0, 0.0, 0, &nav.grid);
        nav.solver.build_all_sync(&nav.grid);
        aosoa.clear();

        ai.factions.set_relation(1, 0, AI_RELATION_HOSTILE, true);
        let target_e = reg.alloc();
        assert_ne!(target_e, GAME_NONE_ENTITY);
        let target_idx = reg.index_of_live(target_e).unwrap();
        aosoa.spawn_entity_at(
            target_idx,
            [0.0, 1.0, 0.0],
            [0.0, 0.0, 0.0, 1.0],
            1.0,
            0.5,
            [0.0; 3],
            0.0,
            0,
            true,
        );
        ai.factions.mark_targetable(target_idx, 0, true, 1.0);

        let mut agents = Vec::with_capacity(64);
        for i in 0..64u32 {
            let e = reg.alloc();
            let idx = reg.index_of_live(e).unwrap();
            let ang = (i as f32) * (core::f32::consts::TAU / 64.0);
            let pos = [ang.cos() * 14.0, 1.0, ang.sin() * 14.0];
            aosoa.spawn_entity_at(
                idx,
                pos,
                [0.0, 0.0, 0.0, 1.0],
                0.6,
                0.6,
                [0.0; 3],
                0.0,
                8,
                true,
            );
            aosoa.mask_tier_b_crowd.insert(idx);
            ai.set_agent(
                idx,
                3,
                Some(AI_BRAIN_BEHAVIOR_TREE),
                1,
                AI_LOD_FULL as u16,
                AI_AGENT_FLAG_NAV | AI_AGENT_FLAG_USES_ATTACK_TOKENS | AI_AGENT_FLAG_ALERTS_SQUAD,
                pos,
                32.0,
            );
            nav.assign_entity(idx, 0, 5.0);
            agents.push(e);
        }

        // Warm up 8 ticks + one alloc/free_with_ai cycle before measuring strict zero-alloc
        for t in 0..8u32 {
            let churn = reg.alloc();
            let churn_idx = reg.index_of_live(churn).unwrap();
            aosoa.spawn_entity_at(
                churn_idx,
                [6.0, 1.0, 6.0],
                [0.0, 0.0, 0.0, 1.0],
                0.6,
                0.6,
                [0.0; 3],
                0.0,
                8,
                true,
            );
            ai.set_agent(
                churn_idx,
                3,
                Some(AI_BRAIN_BEHAVIOR_TREE),
                1,
                AI_LOD_FULL as u16,
                AI_AGENT_FLAG_NAV,
                [6.0, 1.0, 6.0],
                16.0,
            );
            nav.assign_entity(churn_idx, 0, 4.0);
            ai.emit_noise(target_e, 0, [0.0, 1.0, 0.0], 30.0, 1, t, Some(&reg), &aosoa);
            ai.request_tactical_query(
                reg.index_of_live(agents[0]).unwrap(),
                AI_TACTICAL_QUERY_COVER,
                [0.0, 1.0, 0.0],
                16.0,
                t,
            );
            ai.request_astar_path(reg.index_of_live(agents[1]).unwrap(), [0.0, 0.0]);
            arena.reset();
            ev.header.count = 0;
            nav.step_tick_with_budget(
                &mut mut_scene,
                &mut aosoa,
                &mut arena,
                t,
                1.0 / 60.0,
                true,
                Some([0.0, 0.0]),
                ai.budget.nav_slice_cells,
                ai.budget.avoid_max_near,
                ai.budget.avoid_k_cand,
            );
            ai.step_tick(
                &mut_scene,
                Some(&mut nav),
                &mut aosoa,
                &mut arena,
                Some(&reg),
                &mut ev,
                [0.0, 1.0, 0.0],
                1.0 / 60.0,
                t,
                t,
            );
            assert!(reg.free_with_ai(
                churn,
                &mut aosoa,
                &mut backend,
                Some(&mut nav),
                Some(&mut ai)
            ));
        }

        let ai0 = reset_and_snap();
        for t in 8..40u32 {
            let churn = reg.alloc();
            let churn_idx = reg.index_of_live(churn).unwrap();
            aosoa.spawn_entity_at(
                churn_idx,
                [6.0, 1.0, 6.0],
                [0.0, 0.0, 0.0, 1.0],
                0.6,
                0.6,
                [0.0; 3],
                0.0,
                8,
                true,
            );
            ai.set_agent(
                churn_idx,
                3,
                Some(AI_BRAIN_BEHAVIOR_TREE),
                1,
                AI_LOD_FULL as u16,
                AI_AGENT_FLAG_NAV,
                [6.0, 1.0, 6.0],
                16.0,
            );
            nav.assign_entity(churn_idx, 0, 4.0);
            ai.emit_noise(target_e, 0, [0.0, 1.0, 0.0], 30.0, 1, t, Some(&reg), &aosoa);
            ai.request_tactical_query(
                reg.index_of_live(agents[(t as usize) & 63]).unwrap(),
                AI_TACTICAL_QUERY_COVER,
                [0.0, 1.0, 0.0],
                16.0,
                t,
            );
            ai.request_astar_path(
                reg.index_of_live(agents[((t + 1) as usize) & 63]).unwrap(),
                [0.0, 0.0],
            );
            arena.reset();
            ev.header.count = 0;
            nav.step_tick_with_budget(
                &mut mut_scene,
                &mut aosoa,
                &mut arena,
                t,
                1.0 / 60.0,
                true,
                Some([0.0, 0.0]),
                ai.budget.nav_slice_cells,
                ai.budget.avoid_max_near,
                ai.budget.avoid_k_cand,
            );
            ai.step_tick(
                &mut_scene,
                Some(&mut nav),
                &mut aosoa,
                &mut arena,
                Some(&reg),
                &mut ev,
                [0.0, 1.0, 0.0],
                1.0 / 60.0,
                t,
                t,
            );
            assert!(reg.free_with_ai(
                churn,
                &mut aosoa,
                &mut backend,
                Some(&mut nav),
                Some(&mut ai)
            ));
        }
        let ai1 = snap();
        assert_eq!(
            ai1.allocs - ai0.allocs,
            0,
            "Steady-state AiWorld + NavWorld + EntityRegistry allocated {} times!",
            ai1.allocs - ai0.allocs
        );
        assert_eq!(
            ai1.reallocs - ai0.reallocs,
            0,
            "Steady-state AiWorld + NavWorld + EntityRegistry reallocated {} times!",
            ai1.reallocs - ai0.reallocs
        );
    }

    // 5. sim_init_configured drop-before-allocate fits cleanly within 32 MiB Wasm budget
    unsafe {
        sim_scene_clear();
        sim_init();
        let _ = sim_step_frame(1.0 / 60.0);
        let base_snap = reset_and_snap();

        let cfg = &mut *sim_config_ptr();
        *cfg = WorldConfig::zeroed();
        cfg.abi_version = GERRY_ABI_VERSION;
        cfg.mode = GAME_WORLD_MODE_EMPTY;
        cfg.flags = WORLD_FLAG_AI_ENABLED | WORLD_FLAG_NAV_ENABLED;
        cfg.body_capacity = 64;
        cfg.light_capacity = 256;
        cfg.seed = 99;
        cfg.camera_quat = [0.0, 0.0, 0.0, 1.0];
        cfg.set_ai_quality_tier(AI_QUALITY_BALANCED);
        *sim_build_tables_ptr() = gerry_abi::WorldBuildTables::zeroed();
        sim_init_configured();
        let _ = sim_step_frame(1.0 / 60.0);

        let after_ai = snap();
        // ~5 MiB .bss + live heap + peak delta must remain well within 32 MiB linear memory!
        assert!(
            after_ai.live_bytes < 16 * 1024 * 1024,
            "Empty+AI+Nav live heap {} B exceeded expected headroom",
            after_ai.live_bytes
        );
        let transition_peak = after_ai
            .peak_live_bytes
            .saturating_sub(base_snap.live_bytes);
        assert!(
            after_ai.peak_live_bytes < 26 * 1024 * 1024,
            "Stress -> Empty+AI+Nav peak heap {} B threatens 32 MiB Wasm budget (delta={transition_peak})",
            after_ai.peak_live_bytes
        );
        let _ = transition_peak;

        // 6. Wave 2 PhysicsQueryBuffer (all 7 query kinds incl. FrameBumpArena overlap) &
        //    TransformHierarchy steady-state: 0 heap allocs / 0 reallocs!
        let blob = make_probe_gcol_blob();
        let stg = sim_scene_stage_alloc(blob.len() as u32);
        assert!(!stg.is_null());
        core::ptr::copy_nonoverlapping(blob.as_ptr(), stg, blob.len());
        assert_eq!(sim_scene_commit(blob.len() as u32), GCOL_STATUS_OK);

        let cfg = &mut *sim_config_ptr();
        *cfg = WorldConfig::zeroed();
        cfg.abi_version = GERRY_ABI_VERSION;
        cfg.mode = GAME_WORLD_MODE_EMPTY;
        cfg.flags = WORLD_FLAG_HIERARCHY_ENABLED;
        cfg.body_capacity = 64;
        cfg.light_capacity = 32;
        cfg.dynamic_shape_count = 2;
        cfg.cohort_count = 1;
        cfg.seed = 404;
        cfg.camera_quat = [0.0, 0.0, 0.0, 1.0];
        let bt = &mut *sim_build_tables_ptr();
        *bt = gerry_abi::WorldBuildTables::zeroed();
        bt.shapes[0] = DynamicShapeSpec {
            kind: DYNAMIC_SHAPE_SPHERE,
            phys_material: 0,
            cohort_bucket: 0,
            flags: SHAPE_FLAG_KINEMATIC_POS,
            half_extents: [0.5, 0.5, 0.5],
            density: 1.0,
            friction: 0.5,
            restitution: 0.2,
            collision_groups_u32: 0,
        };
        bt.shapes[1] = DynamicShapeSpec {
            kind: DYNAMIC_SHAPE_SPHERE,
            phys_material: 0,
            cohort_bucket: 0,
            flags: 0,
            half_extents: [0.5, 0.5, 0.5],
            density: 1.0,
            friction: 0.5,
            restitution: 0.2,
            collision_groups_u32: 0,
        };
        sim_init_configured();

        let push = |cmd: GameCommand| {
            let ring = &mut *sim_cmd_ptr();
            if ring.header.magic != GAME_CMD_MAGIC {
                ring.header.magic = GAME_CMD_MAGIC;
                ring.header.abi_version = GERRY_ABI_VERSION;
                ring.header.capacity = GAME_CMD_CAPACITY as u32;
                ring.header.count = 0;
            }
            let c = ring.header.count as usize;
            ring.slots[c] = cmd;
            ring.header.count = (c + 1) as u32;
        };

        let root_e = sim_entity_alloc();
        let child_e = sim_entity_alloc();
        let char_e = sim_entity_alloc();
        let joint_a = sim_entity_alloc();
        for (e, shape_id, pos) in [
            (root_e, 0u16, [0.0, 2.0, 0.0]),
            (child_e, 0, [2.0, 2.0, 0.0]),
            (char_e, 0, [0.5, 1.0, 0.0]),
            (joint_a, 1, [-4.0, 3.0, 0.0]),
        ] {
            push(GameCommand {
                opcode: gerry_abi::GAME_OP_SPAWN_BODY,
                flags: 0,
                aux16: shape_id,
                target: e,
                payload: GameCommandPayload {
                    spawn: SpawnPayload {
                        pos,
                        scale: 1.0,
                        tags: 1,
                        cohort_bucket: 0,
                        phys_material: 0,
                        spawn_flags: SPAWN_FLAG_RENDERABLE,
                    },
                },
            });
        }
        push(GameCommand {
            opcode: GAME_OP_SET_PARENT,
            flags: 0,
            aux16: PARENT_FLAG_INHERIT_ROT | PARENT_FLAG_INHERIT_SCALE,
            target: child_e,
            payload: GameCommandPayload {
                raw_words: [root_e, 0, 0, 0, 0, 0],
            },
        });
        push(GameCommand {
            opcode: GAME_OP_CHAR_CREATE,
            flags: 0,
            aux16: 0,
            target: char_e,
            payload: GameCommandPayload {
                raw_words: [
                    0.5f32.to_bits(),
                    0.3f32.to_bits(),
                    0.8f32.to_bits(),
                    0.2f32.to_bits(),
                    0.01f32.to_bits(),
                    0,
                ],
            },
        });
        push(GameCommand {
            opcode: GAME_OP_JOINT_CREATE,
            flags: JOINT_KIND_REVOLUTE,
            aux16: 0,
            target: joint_a,
            payload: GameCommandPayload {
                joint: JointPayload {
                    entity_b: GAME_NONE_ENTITY,
                    anchor_a: [0.0, 1.0, 0.0],
                    axis_snorm16: [0, 0, i16::MAX],
                    joint_flags: JOINT_FLAG_MOTOR_ENABLED,
                },
            },
        });

        let run_queries = || {
            let qb = &mut *sim_physics_query_ptr();
            let reqs = [
                (
                    PHYSICS_QUERY_RAY_CLOSEST,
                    [0.0, 5.0, 0.0],
                    [0.0, -1.0, 0.0],
                    0.0,
                ),
                (
                    PHYSICS_QUERY_RAY_ANY,
                    [-4.0, 5.0, 0.0],
                    [0.0, -1.0, 0.0],
                    0.0,
                ),
                (
                    PHYSICS_QUERY_SPHERE_CAST,
                    [0.0, 6.0, 0.0],
                    [0.0, -1.0, 0.0],
                    0.4,
                ),
                (
                    PHYSICS_QUERY_CAPSULE_CAST,
                    [0.0, 6.0, 0.0],
                    [0.0, -1.0, 0.0],
                    0.3,
                ),
                (
                    PHYSICS_QUERY_BOX_CAST,
                    [0.0, 6.0, 0.0],
                    [0.0, -1.0, 0.0],
                    0.4,
                ),
                (
                    PHYSICS_QUERY_SPHERE_OVERLAP,
                    [0.5, 2.0, 0.0],
                    [0.0, 0.0, 0.0],
                    5.0,
                ),
                (
                    PHYSICS_QUERY_POINT_PROJECT,
                    [0.0, 1.5, 0.0],
                    [0.0, 0.0, 0.0],
                    0.0,
                ),
            ];
            for (i, &(kind, orig, dir, arg0)) in reqs.iter().enumerate() {
                let mut r = PhysicsQueryRequest::zeroed();
                r.kind = kind;
                r.flags = PQ_FLAG_SOLID | PQ_FLAG_INCLUDE_SENSORS;
                r.max_hits = 16;
                r.exclude_entity = GAME_NONE_ENTITY;
                r.max_toi = 20.0;
                r.origin = orig;
                r.arg0 = arg0;
                r.dir_or_extents = if kind == PHYSICS_QUERY_BOX_CAST {
                    [0.0, -1.0, 0.0]
                } else {
                    dir
                };
                r.arg1 = 0.4;
                qb.requests[i] = r;
            }
            let hits = sim_physics_query_exec(reqs.len() as u32);
            assert!(
                hits >= 5,
                "expected multiple query hits across batch, got {hits}"
            );
            let mut single_hit = [0.0f32; 12];
            assert_eq!(
                sim_physics_raycast(
                    0.0,
                    5.0,
                    0.0,
                    0.0,
                    -1.0,
                    0.0,
                    20.0,
                    PQ_FLAG_SOLID as u32,
                    0,
                    GAME_NONE_ENTITY,
                    single_hit.as_mut_ptr(),
                ),
                1
            );
            let mut cst = [0.0f32; 8];
            assert_eq!(sim_char_state(char_e, cst.as_mut_ptr()), 1);
            let _ = sim_voice_occlusion(0);
            let _ = sim_heap_used_bytes();
        };

        // Warmup KCC + Joint solver + QueryPipeline capacity before steady-state measurement
        for _ in 0..4u32 {
            push(GameCommand {
                opcode: GAME_OP_CHAR_MOVE,
                flags: 0,
                aux16: 0,
                target: char_e,
                payload: GameCommandPayload {
                    vec3: Vec3Payload {
                        v: [0.02, -0.05, 0.0],
                        p: [0.0; 3],
                    },
                },
            });
            let _ = sim_step_frame(1.0 / 60.0);
        }

        // Test 6A: KCC + Joint motor stepping causes zero net live-byte growth (`<= 4096 B`)
        let kj0 = reset_and_snap();
        for _ in 0..32u32 {
            push(GameCommand {
                opcode: GAME_OP_CHAR_MOVE,
                flags: 0,
                aux16: 0,
                target: char_e,
                payload: GameCommandPayload {
                    vec3: Vec3Payload {
                        v: [0.02, -0.05, 0.0],
                        p: [0.0; 3],
                    },
                },
            });
            push(GameCommand {
                opcode: GAME_OP_JOINT_SET_MOTOR,
                flags: 0,
                aux16: 0,
                target: 0,
                payload: GameCommandPayload {
                    raw_words: [
                        0.0f32.to_bits(),
                        2.0f32.to_bits(),
                        20.0f32.to_bits(),
                        2.0f32.to_bits(),
                        50.0f32.to_bits(),
                        1,
                    ],
                },
            });
            let _ = sim_step_frame(1.0 / 60.0);
        }
        let kj1 = snap();
        let kj_net = (kj1.live_bytes as isize - kj0.live_bytes as isize).unsigned_abs();
        assert!(
            kj_net <= 4096,
            "KCC + Joint cycle leaked steady-state heap: net_bytes={kj_net}"
        );

        // Despawn dynamic joint body so only kinematic parent-child hierarchy + static scene remain active
        push(GameCommand {
            opcode: gerry_abi::GAME_OP_DESPAWN,
            flags: 0,
            aux16: 0,
            target: joint_a,
            payload: GameCommandPayload { raw_words: [0; 6] },
        });
        let _ = sim_step_frame(1.0 / 60.0);
        run_queries();

        // Test 6B: Strict ZERO heap allocs & ZERO reallocs across QueryPipeline (all 7 kinds) +
        //          TransformHierarchy topological propagate (`sim_step_frame(0.0)` bypasses Rapier
        //          0.36 `StagedIslandSolver` per-step internal scratch `Vec` while running commands,
        //          16-bucket `FrameBumpArena` sort, `AoSoAWorld` TRS propagation & culling).
        let w0 = reset_and_snap();
        for f in 0..32u32 {
            let ang = (f as f32) * 0.05;
            let (s, c) = (ang * 0.5).sin_cos();
            let qz = (s * 32767.0) as i16;
            let qw = (c * 32767.0) as i16;
            push(GameCommand {
                opcode: GAME_OP_SET_LOCAL_POSE,
                flags: 0,
                aux16: 0,
                target: child_e,
                payload: GameCommandPayload {
                    pose: PoseQuatPayload {
                        pos: [2.0, 0.0, 0.0],
                        quat_snorm16: [0, 0, qz, qw],
                        _reserved: 1.0f32.to_bits(),
                    },
                },
            });
            let _ = sim_step_frame(0.0);
            run_queries();
        }
        let w1 = snap();
        assert_eq!(
            w1.allocs - w0.allocs,
            0,
            "Steady-state Wave 2 QueryPipeline + TransformHierarchy allocated {} times!",
            w1.allocs - w0.allocs
        );
        assert_eq!(
            w1.reallocs - w0.reallocs,
            0,
            "Steady-state Wave 2 QueryPipeline + TransformHierarchy reallocated {} times!",
            w1.reallocs - w0.reallocs
        );

        // 7. Polish subsystem steady-state zero-alloc probe & disabled 0 B heap delta check
        sim_scene_clear();
        let cfg = &mut *sim_config_ptr();
        *cfg = WorldConfig::zeroed();
        cfg.abi_version = GERRY_ABI_VERSION;
        cfg.mode = GAME_WORLD_MODE_EMPTY;
        cfg.flags = 0;
        cfg.body_capacity = 16;
        cfg.dynamic_shape_count = 1;
        cfg.cohort_count = 1;
        cfg.seed = 909;
        cfg.camera_quat = [0.0, 0.0, 0.0, 1.0];
        let bt = &mut *sim_build_tables_ptr();
        *bt = gerry_abi::WorldBuildTables::zeroed();
        bt.shapes[0] = DynamicShapeSpec {
            kind: DYNAMIC_SHAPE_SPHERE,
            phys_material: 0,
            cohort_bucket: 0,
            flags: SHAPE_FLAG_KINEMATIC_POS,
            half_extents: [0.5, 0.5, 0.5],
            density: 1.0,
            friction: 0.5,
            restitution: 0.0,
            collision_groups_u32: 0,
        };
        sim_init_configured();
        let ft_off =
            core::slice::from_raw_parts(sim_feature_table_ptr(), sim_feature_table_len() as usize);
        assert!(!ft_off.iter().any(|e| e.feature_id == FEATURE_POLISH));
        let heap_off = sim_heap_used_bytes();

        cfg.flags = WORLD_FLAG_POLISH_ENABLED;
        let pre_polish_snap = reset_and_snap();
        sim_init_configured();
        let post_polish_snap = snap();
        let ft_on =
            core::slice::from_raw_parts(sim_feature_table_ptr(), sim_feature_table_len() as usize);
        assert!(ft_on.iter().any(|e| e.feature_id == FEATURE_POLISH));
        let heap_on = sim_heap_used_bytes();
        assert!(heap_on > heap_off);
        assert!(
            post_polish_snap.peak_live_bytes < 26 * 1024 * 1024,
            "Polish transition peak {} B threatens 32 MiB Wasm budget",
            post_polish_snap.peak_live_bytes
        );
        let _ = pre_polish_snap;

        let e_lod = sim_entity_alloc();
        push(GameCommand {
            opcode: gerry_abi::GAME_OP_SPAWN_BODY,
            flags: 0,
            aux16: 0,
            target: e_lod,
            payload: GameCommandPayload {
                spawn: SpawnPayload {
                    pos: [0.0, 2.0, -20.0],
                    scale: 1.0,
                    tags: 1,
                    cohort_bucket: 0,
                    phys_material: 0,
                    spawn_flags: SPAWN_FLAG_RENDERABLE,
                },
            },
        });
        push(GameCommand {
            opcode: GAME_OP_POLISH_SET_CULL_POLICY,
            flags: 0,
            aux16: 0,
            target: 0,
            payload: GameCommandPayload {
                polish_cull: PolishCullPolicyPayload {
                    viewport_height_px: 1000.0,
                    tan_half_fov_y: 0.5,
                    subpixel_min_px: 1.5,
                    hysteresis_ratio: 0.20,
                    policy_flags: POLISH_CULL_POLICY_FLAG_PER_ENTITY_LOD
                        | POLISH_CULL_POLICY_FLAG_SUBPIXEL,
                    min_dwell_frames: 16,
                },
            },
        });
        push(GameCommand {
            opcode: GAME_OP_POLISH_SET_BUCKET_LOD_SPEC,
            flags: 0,
            aux16: 2000,
            target: 0,
            payload: GameCommandPayload {
                polish_lod: PolishBucketLodSpec {
                    bound_radius: 1.0,
                    simplify_scale: 1.0,
                    lod1_error: 0.05,
                    lod2_error: 0.15,
                    subpixel_min_px: 1.5,
                    max_distance: 0.0,
                },
            },
        });
        let _ = polish_residency_configure(1024, 0, 2);
        let _ = polish_boot_advance(5, 8_000, 1);
        let _ = polish_record_compile_stage(POLISH_COMPILE_STAGE_MESH_LOAD, 1);
        let _ = sim_step_frame(0.0);

        let pol0 = reset_and_snap();
        for f in 1..=32u32 {
            let _ = polish_record_frame_timing(16_000, 1_500, 10_000);
            let _ = polish_residency_touch_and_plan(f, 4096, 0, 0, 100, 1);
            let _ = polish_residency_complete(f, 4096, 0, 0, 1);
            let _ = sim_step_frame(0.0);
        }
        let pol1 = snap();
        assert_eq!(
            pol1.allocs - pol0.allocs,
            0,
            "Polish steady state allocated {} times!",
            pol1.allocs - pol0.allocs
        );
        assert_eq!(
            pol1.reallocs - pol0.reallocs,
            0,
            "Polish steady state reallocated {} times!",
            pol1.reallocs - pol0.reallocs
        );
        assert_eq!((*polish_snapshot_host_ptr()).magic, gerry_abi::POLISH_MAGIC);
        assert_eq!(
            (*polish_cmd_ring_host_ptr()).header.magic,
            gerry_abi::POLISH_CMD_RING_MAGIC
        );

        sim_scene_clear();
        sim_init();
    }
}

#[test]
fn verify_aosoa_world_forbids_prev_transforms_bss_regression() {
    // Compile-time guardrail preventing any +2..3.56 MiB CPU prev-transforms .bss regression
    // (FEATURE_PREV_TRANSFORMS permanently rejected in favor of Feature 11 GPU entityHistory).
    const _: () = assert!(core::mem::size_of::<AoSoAWorld>() <= 4_600_000);
    const _: () = assert!(core::mem::size_of::<AiWorld>() <= 2_726_297);
    const _: () = assert!(core::mem::size_of::<PolishWorld>() <= 131_072);
    assert!(core::mem::size_of::<AoSoAWorld>() <= 4_600_000);
    assert!(core::mem::size_of::<AiWorld>() <= 2_726_297);
    assert!(core::mem::size_of::<PolishWorld>() <= 131_072);
}
