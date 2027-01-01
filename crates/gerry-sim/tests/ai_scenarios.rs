//! Standalone Integration, Tactical Scenario & Zero-Alloc CountingAllocator Test Suite
//! (`crates/gerry-sim/tests/ai_scenarios.rs`).

use core::cell::Cell;
use gerry_abi::{
    gcol_compute_blob_hash, AiBudgetConfig, GameEventBuffer, GcolBox, GcolHeader, GcolMaterial,
    GcolSectionEntry, GcolShape, AI_AGENT_FLAG_NAV, AI_AGENT_FLAG_USES_ATTACK_TOKENS,
    AI_BRAIN_BEHAVIOR_TREE, AI_BRAIN_CROWD_FSM, AI_BRAIN_FSM, AI_BRAIN_UTILITY,
    AI_INFO_FLAG_BUDGET_SATURATED, AI_LOD_AUTO, AI_LOD_FULL, AI_RELATION_HOSTILE,
    AI_TACTICAL_QUERY_COVER, AI_TACTICAL_QUERY_FLANK, DEBUG_MASK_ALL,
    GAME_EVENT_AI_TARGET_ACQUIRED, GAME_NONE_ENTITY, GCOL_FLAG_DIM2, GCOL_HEADER_BYTES, GCOL_MAGIC,
    GCOL_MAT_FLAG_ENCLOSURE_WALL, GCOL_SHAPE_BOX, GCOL_SHAPE_FLAG_ACOUSTIC,
    GCOL_SHAPE_FLAG_AXIS_ALIGNED, GCOL_SHAPE_FLAG_PHYS, GCOL_SHAPE_FLAG_TOGGLEABLE, GCOL_TAG_BOXS,
    GCOL_TAG_MATL, GCOL_TAG_SHAP, GCOL_VERSION_MAJOR,
};
use gerry_sim::ai::archetype::{AgentDef, ARCHETYPE_FLAG_CAN_COVER, ARCHETYPE_FLAG_CAN_FLANK};
use gerry_sim::ai::blackboard::{
    AI_STATE_DEAD, AI_STATE_INVESTIGATE, ASTAR_STATUS_PENDING, ASTAR_STATUS_READY, NO_RICH_SLOT,
    RICH_MEM_NOISE_VALID, RICH_MEM_TACTICAL_VALID,
};
use gerry_sim::ai::AiWorld;
use gerry_sim::aosoa::AoSoAWorld;
use gerry_sim::arena::{FrameBumpArena, FRAME_ARENA_BYTES};
use gerry_sim::nav::grid::NavGridDesc;
use gerry_sim::nav::NavWorld;
use gerry_sim::physics::build_static_scene_boxes;
use gerry_sim::static_scene::StaticScene;
use std::alloc::{GlobalAlloc, Layout, System};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Mutex;

// ============================================================================
// Thread-Isolated CountingAllocator for Zero Steady-State Allocation Proof
// ============================================================================

struct CountingAllocator;

static THREAD_ALLOC_CALLS: AtomicUsize = AtomicUsize::new(0);
static THREAD_REALLOC_CALLS: AtomicUsize = AtomicUsize::new(0);
static SCENARIO_SERIAL_LOCK: Mutex<()> = Mutex::new(());

std::thread_local! {
    static COUNTING_ACTIVE: Cell<bool> = const { Cell::new(false) };
}

unsafe impl GlobalAlloc for CountingAllocator {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        let ptr = unsafe { System.alloc(layout) };
        if !ptr.is_null() {
            let active = COUNTING_ACTIVE.try_with(|c| c.get()).unwrap_or(false);
            if active {
                THREAD_ALLOC_CALLS.fetch_add(1, Ordering::Relaxed);
            }
        }
        ptr
    }

    unsafe fn alloc_zeroed(&self, layout: Layout) -> *mut u8 {
        let ptr = unsafe { System.alloc_zeroed(layout) };
        if !ptr.is_null() {
            let active = COUNTING_ACTIVE.try_with(|c| c.get()).unwrap_or(false);
            if active {
                THREAD_ALLOC_CALLS.fetch_add(1, Ordering::Relaxed);
            }
        }
        ptr
    }

    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        unsafe { System.dealloc(ptr, layout) };
    }

    unsafe fn realloc(&self, ptr: *mut u8, layout: Layout, new_size: usize) -> *mut u8 {
        let new_ptr = unsafe { System.realloc(ptr, layout, new_size) };
        if !new_ptr.is_null() {
            let active = COUNTING_ACTIVE.try_with(|c| c.get()).unwrap_or(false);
            if active {
                THREAD_REALLOC_CALLS.fetch_add(1, Ordering::Relaxed);
            }
        }
        new_ptr
    }
}

#[global_allocator]
static GLOBAL: CountingAllocator = CountingAllocator;

// ============================================================================
// GCOL Static Scene Builders
// ============================================================================

fn pod_bytes<T: Copy>(val: &T) -> &[u8] {
    unsafe {
        core::slice::from_raw_parts((val as *const T) as *const u8, core::mem::size_of::<T>())
    }
}

fn align16(v: usize) -> usize {
    (v + 15) & !15
}

struct BoxSpec {
    center: [f32; 3],
    half: [f32; 3],
    group_id: u16,
    toggleable: bool,
}

fn build_gcol_from_boxes(specs: &[BoxSpec]) -> Vec<u8> {
    let flags = if cfg!(all(feature = "dim2", not(feature = "dim3"))) {
        GCOL_FLAG_DIM2
    } else {
        0
    };
    let mat = GcolMaterial {
        name_hash: 1,
        absorption_u16: 58_000,
        tau_mm: 0,
        friction_u8: 75,
        restitution_u8: 20,
        mat_flags: GCOL_MAT_FLAG_ENCLOSURE_WALL,
        surface_class: 2,
        _reserved: 0,
    };

    let n = specs.len();
    let dir_start = GCOL_HEADER_BYTES;
    let dir_bytes = 3 * GcolSectionEntry::SIZE;
    let off_matl = align16(dir_start + dir_bytes);
    let off_shap = align16(off_matl + GcolMaterial::SIZE);
    let off_boxs = align16(off_shap + n * GcolShape::SIZE);
    let total = align16(off_boxs + n * GcolBox::SIZE);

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
            size: (n * GcolShape::SIZE) as u32,
            count: n as u32,
        },
        GcolSectionEntry {
            tag: GCOL_TAG_BOXS,
            offset: off_boxs as u32,
            size: (n * GcolBox::SIZE) as u32,
            count: n as u32,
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
        shape_count: n as u32,
        world_aabb_min: [-64.0, -4.0, -64.0],
        world_aabb_max: [64.0, 12.0, 64.0],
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
    for (i, sp) in specs.iter().enumerate() {
        let (center, half) = if cfg!(all(feature = "dim2", not(feature = "dim3"))) {
            (
                [sp.center[0], sp.center[2], 0.0],
                [sp.half[0], sp.half[2], 1.0],
            )
        } else {
            (sp.center, sp.half)
        };
        let s = GcolShape {
            name_hash: (i + 1) as u32,
            kind: GCOL_SHAPE_BOX,
            material_id: 0,
            flags: GCOL_SHAPE_FLAG_PHYS
                | GCOL_SHAPE_FLAG_ACOUSTIC
                | GCOL_SHAPE_FLAG_AXIS_ALIGNED
                | if sp.toggleable {
                    GCOL_SHAPE_FLAG_TOGGLEABLE
                } else {
                    0
                },
            group_id: sp.group_id,
            box_ref: i as u32,
            aabb_min: [
                center[0] - half[0],
                center[1] - half[1],
                center[2] - half[2],
            ],
            aabb_max: [
                center[0] + half[0],
                center[1] + half[1],
                center[2] + half[2],
            ],
            ..GcolShape::zeroed()
        };
        let b = GcolBox {
            center,
            half_extents: half,
            quat_xyzw: [0.0, 0.0, 0.0, 1.0],
            angle_rad: 0.0,
            _reserved: 0,
        };
        blob[off_shap + i * GcolShape::SIZE..off_shap + (i + 1) * GcolShape::SIZE]
            .copy_from_slice(pod_bytes(&s));
        blob[off_boxs + i * GcolBox::SIZE..off_boxs + (i + 1) * GcolBox::SIZE]
            .copy_from_slice(pod_bytes(&b));
    }
    let h = gcol_compute_blob_hash(&blob);
    blob[48..56].copy_from_slice(&h.to_le_bytes());
    blob
}

fn make_doorway_scene(door_closed: bool) -> StaticScene {
    let mut specs = vec![
        BoxSpec {
            center: [0.0, 1.0, -11.5],
            half: [0.5, 1.0, 10.0],
            group_id: 0,
            toggleable: false,
        },
        BoxSpec {
            center: [0.0, 1.0, 11.5],
            half: [0.5, 1.0, 10.0],
            group_id: 0,
            toggleable: false,
        },
    ];
    if door_closed {
        specs.push(BoxSpec {
            center: [0.0, 1.0, 0.0],
            half: [0.5, 1.0, 1.5],
            group_id: 3,
            toggleable: true,
        });
    }
    let blob = build_gcol_from_boxes(&specs);
    StaticScene::from_gcol(&blob).unwrap()
}

fn make_u_trap_scene() -> StaticScene {
    let specs = [
        // East back wall of U
        BoxSpec {
            center: [4.0, 1.0, 0.0],
            half: [0.5, 1.0, 5.5],
            group_id: 0,
            toggleable: false,
        },
        // North arm
        BoxSpec {
            center: [0.0, 1.0, 5.0],
            half: [4.0, 1.0, 0.5],
            group_id: 0,
            toggleable: false,
        },
        // South arm
        BoxSpec {
            center: [0.0, 1.0, -5.0],
            half: [4.0, 1.0, 0.5],
            group_id: 0,
            toggleable: false,
        },
    ];
    let blob = build_gcol_from_boxes(&specs);
    StaticScene::from_gcol(&blob).unwrap()
}

#[inline]
fn ground_xz(pos: [f32; 3], use_xy: bool) -> [f32; 2] {
    if use_xy {
        [pos[0], pos[1]]
    } else {
        [pos[0], pos[2]]
    }
}

#[inline]
fn make_pos(x: f32, z: f32, use_xy: bool) -> [f32; 3] {
    if use_xy {
        [x, z, 0.0]
    } else {
        [x, 0.5, z]
    }
}

fn setup_nav_slice(scene: &mut StaticScene) -> Box<NavWorld> {
    let mut nav = NavWorld::boxed_new();
    let mut desc = NavGridDesc::default_slice();
    desc.inflate_m = 0.25;
    nav.grid.configure(desc);
    nav.grid.bake_static(scene);
    nav
}

// ============================================================================
// Required Integration Scenarios & Verification Tests
// ============================================================================

#[test]
fn doorway_squeeze() {
    let _g = SCENARIO_SERIAL_LOCK
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let mut scene = make_doorway_scene(false);
    let use_xy = scene.ground_axes()[1] == 1;
    let mut nav = setup_nav_slice(&mut scene);
    nav.solver.set_goal(0, 7.0, 0.0, 0, &nav.grid);
    for _ in 0..8 {
        nav.solver.step_build_slice(&nav.grid);
    }

    let mut aosoa = AoSoAWorld::boxed_initialized();
    let mut arena = FrameBumpArena::boxed_zeroed();
    let mut events = GameEventBuffer::zeroed();
    let mut ai = AiWorld::boxed_new();
    ai.budget = AiBudgetConfig::ultra();
    ai.factions.set_relation(1, 2, AI_RELATION_HOSTILE, true);

    // Target beacon on East side of doorway
    aosoa.spawn_entity_at(
        100,
        make_pos(8.0, 0.0, use_xy),
        [0.0, 0.0, 0.0, 1.0],
        1.0,
        0.5,
        [0.0; 3],
        0.0,
        0,
        true,
    );
    ai.factions.mark_targetable(100, 2, true, 1.0);

    // 8 agents clustered on West side squeezing through 3m doorway at Z=0
    for i in 0..8u32 {
        let row = (i / 4) as f32;
        let col = (i % 4) as f32 - 1.5;
        let pos = make_pos(-4.5 - row * 1.4, col * 1.4, use_xy);
        aosoa.spawn_entity_at(
            i,
            pos,
            [0.0, 0.0, 0.0, 1.0],
            1.0,
            0.45,
            [0.0; 3],
            0.0,
            0,
            true,
        );
        ai.set_agent(
            i,
            1,
            Some(AI_BRAIN_FSM),
            1,
            AI_LOD_FULL as u16,
            AI_AGENT_FLAG_NAV,
            pos,
            40.0,
        );
        ai.hot.target_handle[i as usize] = 100;
        let rslot = ai.hot.rich_slot[i as usize];
        if let Some(r) = ai.rich.get_mut(rslot) {
            r.lkp_pos = make_pos(8.0, 0.0, use_xy);
            r.mem_flags |= gerry_sim::ai::blackboard::RICH_MEM_LKP_VALID;
            r.forget_ttl_ticks = 600;
        }
    }

    for tick in 1..=360 {
        arena.reset();
        ai.step_tick(
            &scene,
            Some(&mut nav),
            &mut aosoa,
            &mut arena,
            None,
            Some(&mut events),
            None,
            [0.0; 3],
            1.0 / 60.0,
            tick,
            tick,
        );
    }

    let crossed = (0..8u32)
        .filter(|&i| aosoa.entity_position(i)[0] > 1.5)
        .count();
    assert!(
        crossed >= 6,
        "Expected >= 6/8 agents to squeeze through doorway, only {crossed} crossed"
    );
}

#[test]
fn head_on_swap() {
    let _g = SCENARIO_SERIAL_LOCK
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let boxes = build_static_scene_boxes();
    let scene = StaticScene::from_default_boxes(&boxes);
    let use_xy = scene.ground_axes()[1] == 1;

    let mut aosoa = AoSoAWorld::boxed_initialized();
    let mut arena = FrameBumpArena::boxed_zeroed();
    let mut events = GameEventBuffer::zeroed();
    let mut ai = AiWorld::boxed_new();
    ai.budget = AiBudgetConfig::ultra();

    // Separate opposing factions (1->2, 3->4) while agents 0 & 1 are friendly to each other
    ai.factions.set_relation(1, 2, AI_RELATION_HOSTILE, true);
    ai.factions.set_relation(3, 4, AI_RELATION_HOSTILE, true);

    // Agent 0 (-8 -> +9), Agent 1 (+8 -> -9)
    aosoa.spawn_entity_at(
        0,
        make_pos(-8.0, 0.0, use_xy),
        [0.0, 0.0, 0.0, 1.0],
        1.0,
        0.5,
        [4.0, 0.0, 0.0],
        0.0,
        0,
        true,
    );
    aosoa.spawn_entity_at(
        1,
        make_pos(8.0, 0.0, use_xy),
        [0.0, 0.0, 0.0, 1.0],
        1.0,
        0.5,
        [-4.0, 0.0, 0.0],
        0.0,
        0,
        true,
    );
    aosoa.spawn_entity_at(
        2,
        make_pos(9.0, 0.0, use_xy),
        [0.0, 0.0, 0.0, 1.0],
        1.0,
        0.5,
        [0.0; 3],
        0.0,
        0,
        true,
    );
    aosoa.spawn_entity_at(
        3,
        make_pos(-9.0, 0.0, use_xy),
        [0.0, 0.0, 0.0, 1.0],
        1.0,
        0.5,
        [0.0; 3],
        0.0,
        0,
        true,
    );

    ai.factions.mark_targetable(2, 2, true, 1.0);
    ai.factions.mark_targetable(3, 4, true, 1.0);

    ai.set_agent(
        0,
        1,
        Some(AI_BRAIN_FSM),
        1,
        AI_LOD_FULL as u16,
        0,
        make_pos(-8.0, 0.0, use_xy),
        40.0,
    );
    ai.set_agent(
        1,
        1,
        Some(AI_BRAIN_FSM),
        3,
        AI_LOD_FULL as u16,
        0,
        make_pos(8.0, 0.0, use_xy),
        40.0,
    );
    ai.hot.target_handle[0] = 2;
    ai.hot.target_handle[1] = 3;
    for (aid, tgt) in [(0usize, 2u32), (1usize, 3u32)] {
        if let Some(r) = ai.rich.get_mut(ai.hot.rich_slot[aid]) {
            r.lkp_pos = aosoa.entity_position(tgt);
            r.mem_flags |= gerry_sim::ai::blackboard::RICH_MEM_LKP_VALID;
            r.forget_ttl_ticks = 600;
        }
    }

    let mut min_sep_sq = f32::INFINITY;
    for tick in 1..=240 {
        arena.reset();
        ai.step_tick(
            &scene,
            None,
            &mut aosoa,
            &mut arena,
            None,
            Some(&mut events),
            None,
            [0.0; 3],
            1.0 / 60.0,
            tick,
            tick,
        );
        let p0 = ground_xz(aosoa.entity_position(0), use_xy);
        let p1 = ground_xz(aosoa.entity_position(1), use_xy);
        let dx = p0[0] - p1[0];
        let dz = p0[1] - p1[1];
        min_sep_sq = min_sep_sq.min(dx * dx + dz * dz);
    }

    let x0 = aosoa.entity_position(0)[0];
    let x1 = aosoa.entity_position(1)[0];
    assert!(x0 > 4.5, "Agent 0 stalled in head-on swap: x0={x0}");
    assert!(x1 < -4.5, "Agent 1 stalled in head-on swap: x1={x1}");
    assert!(
        min_sep_sq >= 0.45 * 0.45,
        "Head-on agents collided too closely: min_sep={}",
        min_sep_sq.sqrt()
    );
}

#[test]
fn u_trap() {
    let _g = SCENARIO_SERIAL_LOCK
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let mut scene = make_u_trap_scene();
    let use_xy = scene.ground_axes()[1] == 1;
    let mut nav = setup_nav_slice(&mut scene);

    let mut aosoa = AoSoAWorld::boxed_initialized();
    let mut arena = FrameBumpArena::boxed_zeroed();
    let mut events = GameEventBuffer::zeroed();
    let mut ai = AiWorld::boxed_new();
    ai.budget = AiBudgetConfig::ultra();
    ai.factions.set_relation(1, 2, AI_RELATION_HOSTILE, true);

    aosoa.spawn_entity_at(
        0,
        make_pos(0.0, 0.0, use_xy),
        [0.0, 0.0, 0.0, 1.0],
        1.0,
        0.45,
        [0.0; 3],
        0.0,
        0,
        true,
    );
    aosoa.spawn_entity_at(
        1,
        make_pos(9.0, 0.0, use_xy),
        [0.0, 0.0, 0.0, 1.0],
        1.0,
        0.45,
        [0.0; 3],
        0.0,
        0,
        true,
    );
    ai.factions.mark_targetable(1, 2, true, 1.0);
    ai.set_agent(
        0,
        1,
        Some(AI_BRAIN_FSM),
        1,
        AI_LOD_FULL as u16,
        0,
        make_pos(0.0, 0.0, use_xy),
        60.0,
    );
    ai.hot.target_handle[0] = 1;
    if let Some(r) = ai.rich.get_mut(ai.hot.rich_slot[0]) {
        r.lkp_pos = make_pos(9.0, 0.0, use_xy);
        r.mem_flags |= gerry_sim::ai::blackboard::RICH_MEM_LKP_VALID;
        r.forget_ttl_ticks = 600;
    }
    assert!(ai.request_astar_path(0, [9.0, 0.0]));

    for tick in 1..=420 {
        arena.reset();
        ai.step_tick(
            &scene,
            Some(&mut nav),
            &mut aosoa,
            &mut arena,
            None,
            Some(&mut events),
            None,
            [0.0; 3],
            1.0 / 60.0,
            tick,
            tick,
        );
    }

    let p0 = ground_xz(aosoa.entity_position(0), use_xy);
    let dx = p0[0] - 9.0;
    let dz = p0[1];
    let dist = (dx * dx + dz * dz).sqrt();
    assert!(
        dist < 3.5 && p0[0] > 5.5,
        "Agent failed to escape U-trap around wall: pos={p0:?}, dist={dist}"
    );
}

#[test]
fn convergence_crowd() {
    let _g = SCENARIO_SERIAL_LOCK
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let boxes = build_static_scene_boxes();
    let mut scene = StaticScene::from_default_boxes(&boxes);
    let use_xy = scene.ground_axes()[1] == 1;
    let mut nav = NavWorld::boxed_new();
    nav.grid.configure(NavGridDesc::default_stress());
    nav.grid.bake_static(&mut scene);
    nav.solver.set_goal(0, 0.0, 0.0, 0, &nav.grid);
    for _ in 0..20 {
        nav.solver.step_build_slice(&nav.grid);
    }

    let mut aosoa = AoSoAWorld::boxed_initialized();
    let mut arena = FrameBumpArena::boxed_zeroed();
    let mut events = GameEventBuffer::zeroed();
    let mut ai = AiWorld::boxed_new();
    ai.budget = AiBudgetConfig::balanced();
    ai.factions.set_relation(1, 2, AI_RELATION_HOSTILE, true);

    aosoa.spawn_entity_at(
        1000,
        make_pos(0.0, 0.0, use_xy),
        [0.0, 0.0, 0.0, 1.0],
        1.0,
        0.5,
        [0.0; 3],
        0.0,
        0,
        true,
    );
    ai.factions.mark_targetable(1000, 2, true, 1.0);

    const N: u32 = 512;
    for i in 0..N {
        let ang = (i as f32) * (core::f32::consts::TAU / (N as f32));
        let r = 18.0 + ((i % 7) as f32) * 1.5;
        let (c, s) = (ang.cos(), ang.sin());
        let pos = make_pos(c * r, s * r, use_xy);
        aosoa.spawn_entity_at(
            i,
            pos,
            [0.0, 0.0, 0.0, 1.0],
            1.0,
            0.45,
            [0.0; 3],
            0.0,
            0,
            true,
        );
        ai.set_agent(
            i,
            0,
            Some(AI_BRAIN_CROWD_FSM),
            1,
            AI_LOD_AUTO,
            AI_AGENT_FLAG_NAV,
            pos,
            0.0,
        );
        ai.hot.target_handle[i as usize] = 1000;
    }

    let avg_dist = |a: &AoSoAWorld| -> f32 {
        let mut sum = 0.0f32;
        for i in 0..N {
            let p = ground_xz(a.entity_position(i), use_xy);
            sum += (p[0] * p[0] + p[1] * p[1]).sqrt();
        }
        sum / (N as f32)
    };

    let d0 = avg_dist(&aosoa);
    for tick in 1..=120 {
        arena.reset();
        ai.step_tick(
            &scene,
            Some(&mut nav),
            &mut aosoa,
            &mut arena,
            None,
            Some(&mut events),
            None,
            [0.0; 3],
            1.0 / 60.0,
            tick,
            tick,
        );
    }
    let d1 = avg_dist(&aosoa);
    assert!(d1 < d0 * 0.75, "Crowd failed to converge: d0={d0}, d1={d1}");
    for i in 0..N {
        let p = aosoa.entity_position(i);
        assert!(p[0].is_finite() && p[1].is_finite() && p[2].is_finite());
    }
}

#[test]
fn wall_los_occlusion() {
    let _g = SCENARIO_SERIAL_LOCK
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let mut scene = make_doorway_scene(true);
    let use_xy = scene.ground_axes()[1] == 1;

    let mut aosoa = AoSoAWorld::boxed_initialized();
    let mut arena = FrameBumpArena::boxed_zeroed();
    let mut events = GameEventBuffer::zeroed();
    let mut ai = AiWorld::boxed_new();
    ai.budget = AiBudgetConfig::ultra();
    ai.factions.set_relation(1, 2, AI_RELATION_HOSTILE, true);

    // Agent at (-6, 0) facing +X, target behind solid closed door at (+6, 0)
    let yaw_east = -core::f32::consts::FRAC_PI_2;
    let quat_east = if use_xy {
        [0.0, 0.0, 0.0, 1.0]
    } else {
        [0.0, (0.5 * yaw_east).sin(), 0.0, (0.5 * yaw_east).cos()]
    };
    aosoa.spawn_entity_at(
        0,
        make_pos(-6.0, 0.0, use_xy),
        quat_east,
        1.0,
        0.5,
        [0.0; 3],
        0.0,
        0,
        true,
    );
    aosoa.spawn_entity_at(
        1,
        make_pos(6.0, 0.0, use_xy),
        [0.0, 0.0, 0.0, 1.0],
        1.0,
        0.5,
        [0.0; 3],
        0.0,
        0,
        true,
    );
    ai.factions.mark_targetable(1, 2, true, 1.0);
    ai.set_agent(
        0,
        1,
        Some(AI_BRAIN_FSM),
        1,
        AI_LOD_FULL as u16,
        0,
        make_pos(-6.0, 0.0, use_xy),
        30.0,
    );

    // Closed door blocks LOS
    for tick in 1..=8 {
        arena.reset();
        ai.step_tick(
            &scene,
            None,
            &mut aosoa,
            &mut arena,
            None,
            Some(&mut events),
            None,
            [0.0; 3],
            1.0 / 60.0,
            tick,
            tick,
        );
    }
    assert_eq!(
        ai.hot.target_handle[0], GAME_NONE_ENTITY,
        "Wall must occlude visual acquisition"
    );

    // Open toggleable door group 3 -> agent acquires target and emits event
    assert!(scene.set_group_state(3, false, 0));
    events.header.count = 0;
    arena.reset();
    ai.step_tick(
        &scene,
        None,
        &mut aosoa,
        &mut arena,
        None,
        Some(&mut events),
        None,
        [0.0; 3],
        1.0 / 60.0,
        9,
        9,
    );
    assert_eq!(ai.hot.target_handle[0], 1);
    let has_acq = (0..events.header.count as usize)
        .any(|i| events.slots[i].kind == GAME_EVENT_AI_TARGET_ACQUIRED && events.slots[i].b == 1);
    assert!(
        has_acq,
        "Expected GAME_EVENT_AI_TARGET_ACQUIRED on door open"
    );
}

#[test]
fn noise_investigation() {
    let _g = SCENARIO_SERIAL_LOCK
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let scene = make_doorway_scene(true);
    let use_xy = scene.ground_axes()[1] == 1;

    let mut aosoa = AoSoAWorld::boxed_initialized();
    let mut arena = FrameBumpArena::boxed_zeroed();
    let mut events = GameEventBuffer::zeroed();
    let mut ai = AiWorld::boxed_new();
    ai.budget = AiBudgetConfig::ultra();
    ai.factions.set_relation(1, 2, AI_RELATION_HOSTILE, true);

    // Agent 0: clear side at (6, 12) (dist 12m, unoccluded)
    // Agent 1: behind wall at (-6, 0) (dist 12m, occluded -> attenuated 0.5x to 8m!)
    // Agent 2: behind wall close at (-1.5, 0) (dist 7.5m <= 8m -> hears muffled sound)
    let p0 = make_pos(6.0, 12.0, use_xy);
    let p1 = make_pos(-6.0, 0.0, use_xy);
    let p2 = make_pos(-1.5, 0.0, use_xy);
    for (id, p) in [(0u32, p0), (1u32, p1), (2u32, p2)] {
        aosoa.spawn_entity_at(
            id,
            p,
            [0.0, 0.0, 0.0, 1.0],
            1.0,
            0.5,
            [0.0; 3],
            0.0,
            0,
            true,
        );
        ai.set_agent(id, 1, Some(AI_BRAIN_FSM), 1, AI_LOD_FULL as u16, 0, p, 30.0);
    }

    let noise_origin = make_pos(6.0, 0.0, use_xy);
    assert!(ai.emit_noise(GAME_NONE_ENTITY, 2, noise_origin, 16.0, 4, 1, None, &aosoa));
    ai.step_tick(
        &scene,
        None,
        &mut aosoa,
        &mut arena,
        None,
        Some(&mut events),
        None,
        [0.0; 3],
        1.0 / 60.0,
        1,
        1,
    );

    let heard = |aid: usize| -> bool {
        let rs = ai.hot.rich_slot[aid];
        ai.rich
            .get(rs)
            .is_some_and(|r| (r.mem_flags & RICH_MEM_NOISE_VALID) != 0)
    };
    assert!(heard(0), "Unoccluded agent at 12m must hear 16m noise");
    assert_eq!(ai.hot.state[0], AI_STATE_INVESTIGATE);
    assert!(
        !heard(1),
        "Wall-occluded agent at 12m must NOT hear attenuated 16m*0.5=8m noise"
    );
    assert!(
        heard(2),
        "Wall-occluded agent at 7.5m <= 8m must hear muffled noise"
    );
}

#[test]
fn attack_token_arbitration() {
    let _g = SCENARIO_SERIAL_LOCK
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let boxes = build_static_scene_boxes();
    let scene = StaticScene::from_default_boxes(&boxes);
    let use_xy = scene.ground_axes()[1] == 1;

    let mut aosoa = AoSoAWorld::boxed_initialized();
    let mut arena = FrameBumpArena::boxed_zeroed();
    let mut events = GameEventBuffer::zeroed();
    let mut ai = AiWorld::boxed_new();
    ai.budget = AiBudgetConfig::ultra();
    ai.budget.attack_tokens = 2;
    ai.factions.set_relation(1, 2, AI_RELATION_HOSTILE, true);

    aosoa.spawn_entity_at(
        99,
        make_pos(0.0, 0.0, use_xy),
        [0.0, 0.0, 0.0, 1.0],
        1.0,
        0.5,
        [0.0; 3],
        0.0,
        0,
        true,
    );
    ai.factions.mark_targetable(99, 2, true, 1.0);

    for i in 0..8u32 {
        let ang = (i as f32) * (core::f32::consts::TAU / 8.0);
        let p = make_pos(ang.cos() * 1.4, ang.sin() * 1.4, use_xy);
        aosoa.spawn_entity_at(i, p, [0.0, 0.0, 0.0, 1.0], 1.0, 0.4, [0.0; 3], 0.0, 0, true);
        ai.set_agent(
            i,
            1,
            Some(AI_BRAIN_FSM),
            1,
            AI_LOD_FULL as u16,
            AI_AGENT_FLAG_USES_ATTACK_TOKENS,
            p,
            20.0,
        );
        ai.hot.target_handle[i as usize] = 99;
        let rs = ai.hot.rich_slot[i as usize];
        if let Some(r) = ai.rich.get_mut(rs) {
            r.mem_flags |= gerry_sim::ai::blackboard::RICH_MEM_HAS_LOS
                | gerry_sim::ai::blackboard::RICH_MEM_LKP_VALID;
            r.lkp_pos = make_pos(0.0, 0.0, use_xy);
            r.forget_ttl_ticks = 300;
        }
    }

    ai.step_tick(
        &scene,
        None,
        &mut aosoa,
        &mut arena,
        None,
        Some(&mut events),
        None,
        [0.0; 3],
        1.0 / 60.0,
        1,
        1,
    );
    assert_eq!(ai.factions.tokens.target_used_tokens(99), 2);
    assert!(ai.stats().attack_tokens_active <= 2);

    // Free token holder 0 -> another waiting attacker claims the freed token
    let first_holder = (0..8u32)
        .find(|&i| ai.factions.tokens.holds_token(99, i))
        .unwrap();
    ai.apply_damage(first_holder, 99, 500.0, &aosoa, None, Some(&mut events), 2);
    assert_eq!(ai.hot.state[first_holder as usize], AI_STATE_DEAD);

    arena.reset();
    ai.step_tick(
        &scene,
        None,
        &mut aosoa,
        &mut arena,
        None,
        Some(&mut events),
        None,
        [0.0; 3],
        1.0 / 60.0,
        2,
        2,
    );
    assert_eq!(ai.factions.tokens.target_used_tokens(99), 2);
    assert!(!ai.factions.tokens.holds_token(99, first_holder));
}

#[test]
fn tactical_cover_flank() {
    let _g = SCENARIO_SERIAL_LOCK
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let specs = [BoxSpec {
        center: [0.0, 1.0, 0.0],
        half: [2.5, 1.5, 0.8],
        group_id: 0,
        toggleable: false,
    }];
    let blob = build_gcol_from_boxes(&specs);
    let mut scene = StaticScene::from_gcol(&blob).unwrap();
    let use_xy = scene.ground_axes()[1] == 1;
    let mut nav = setup_nav_slice(&mut scene);

    let mut aosoa = AoSoAWorld::boxed_initialized();
    let mut arena = FrameBumpArena::boxed_zeroed();
    let mut events = GameEventBuffer::zeroed();
    let mut ai = AiWorld::boxed_new();
    ai.budget = AiBudgetConfig::ultra();

    let mut def = AgentDef::ranged_skirmisher();
    def.flags |= ARCHETYPE_FLAG_CAN_COVER | ARCHETYPE_FLAG_CAN_FLANK;
    ai.archetypes.set_def(2, def);

    let agent_pos = make_pos(-4.0, 2.5, use_xy);
    let threat_pos = make_pos(0.0, 8.0, use_xy);
    aosoa.spawn_entity_at(
        0,
        agent_pos,
        [0.0, 0.0, 0.0, 1.0],
        1.0,
        0.5,
        [0.0; 3],
        0.0,
        0,
        true,
    );
    ai.set_agent(
        0,
        2,
        Some(AI_BRAIN_UTILITY),
        1,
        AI_LOD_FULL as u16,
        0,
        agent_pos,
        30.0,
    );

    assert!(ai.request_tactical_query(0, AI_TACTICAL_QUERY_COVER, threat_pos, 10.0, 7));
    ai.step_tick(
        &scene,
        Some(&mut nav),
        &mut aosoa,
        &mut arena,
        None,
        Some(&mut events),
        None,
        [0.0; 3],
        1.0 / 60.0,
        1,
        1,
    );
    let rs = ai.hot.rich_slot[0];
    let r = ai.rich.get(rs).unwrap();
    assert_ne!(r.mem_flags & RICH_MEM_TACTICAL_VALID, 0);
    let cover_eye = if use_xy {
        r.tactical_pos
    } else {
        [
            r.tactical_pos[0],
            r.tactical_pos[1] + 1.2,
            r.tactical_pos[2],
        ]
    };
    let threat_eye = if use_xy {
        threat_pos
    } else {
        [threat_pos[0], threat_pos[1] + 1.2, threat_pos[2]]
    };
    assert!(
        scene.segment_blocked(cover_eye, threat_eye, GCOL_SHAPE_FLAG_PHYS, 0),
        "Cover position {:?} must be occluded from threat {:?}",
        r.tactical_pos,
        threat_pos
    );

    // Flank query from south-west relative to threat at (0, 8)
    arena.reset();
    assert!(ai.request_tactical_query(0, AI_TACTICAL_QUERY_FLANK, threat_pos, 12.0, 8));
    ai.step_tick(
        &scene,
        Some(&mut nav),
        &mut aosoa,
        &mut arena,
        None,
        Some(&mut events),
        None,
        [0.0; 3],
        1.0 / 60.0,
        2,
        2,
    );
    let r2 = ai.rich.get(rs).unwrap();
    let flank_eye = if use_xy {
        r2.tactical_pos
    } else {
        [
            r2.tactical_pos[0],
            r2.tactical_pos[1] + 1.2,
            r2.tactical_pos[2],
        ]
    };
    assert!(
        !scene.segment_blocked(flank_eye, threat_eye, GCOL_SHAPE_FLAG_PHYS, 0),
        "Flank position must retain line of sight to threat"
    );
}

#[test]
fn multi_faction_50k_target_registry() {
    let _g = SCENARIO_SERIAL_LOCK
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let boxes = build_static_scene_boxes();
    let scene = StaticScene::from_default_boxes(&boxes);
    let use_xy = scene.ground_axes()[1] == 1;

    let mut aosoa = AoSoAWorld::boxed_initialized();
    let mut arena = FrameBumpArena::boxed_zeroed();
    let mut events = GameEventBuffer::zeroed();
    let mut ai = AiWorld::boxed_new();
    ai.budget = AiBudgetConfig::ultra();

    for f in 0..8u8 {
        ai.factions
            .set_relation(f, (f + 1) & 7, AI_RELATION_HOSTILE, true);
    }

    // 40,000 Crowd AI agents + 10,000 targetables across 8 factions (50,000 total active!)
    for eid in 0..50_000u32 {
        let gx = ((eid % 250) as f32 - 125.0) * 0.9;
        let gz = ((eid / 250) as f32 - 100.0) * 0.9;
        let p = make_pos(gx, gz, use_xy);
        aosoa.spawn_entity_at(
            eid,
            p,
            [0.0, 0.0, 0.0, 1.0],
            1.0,
            0.4,
            [0.0; 3],
            0.0,
            0,
            false,
        );
        let fac = (eid % 8) as u8;
        if eid < 40_000 {
            assert!(ai.set_agent(
                eid,
                0,
                Some(AI_BRAIN_CROWD_FSM),
                fac,
                AI_LOD_AUTO,
                0,
                p,
                0.0
            ));
        } else {
            ai.factions
                .mark_targetable(eid, fac, true, 1.0 + (fac as f32) * 0.25);
        }
    }

    ai.step_tick(
        &scene,
        None,
        &mut aosoa,
        &mut arena,
        None,
        Some(&mut events),
        None,
        [0.0; 3],
        1.0 / 60.0,
        1,
        1,
    );

    let st = ai.stats();
    assert_eq!(st.active_agents, 40_000);
    assert_eq!(st.targetable_entities, 10_000);
    assert!(st.thinks_this_tick <= ai.budget.ai_think_per_tick);
    assert!(st.los_rays_this_tick <= ai.budget.los_rays_per_tick);
    assert!(arena.high_water_mark_bytes() <= FRAME_ARENA_BYTES);
    assert_eq!(ai.rich.used_count(), 0);
    for &slot in &ai.hot.rich_slot[..40_000] {
        assert_eq!(slot, NO_RICH_SLOT);
    }
}

#[test]
fn mobile_vs_ultra_budget_determinism() {
    let _g = SCENARIO_SERIAL_LOCK
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let boxes = build_static_scene_boxes();
    let mut scene = StaticScene::from_default_boxes(&boxes);
    let use_xy = scene.ground_axes()[1] == 1;
    let mut nav = setup_nav_slice(&mut scene);

    let mut run_preset = |preset: AiBudgetConfig| -> (u64, u32, u32, u32, u32) {
        let mut aosoa = AoSoAWorld::boxed_initialized();
        let mut arena = FrameBumpArena::boxed_zeroed();
        let mut events = GameEventBuffer::zeroed();
        let mut ai = AiWorld::boxed_with_budget(preset, 777);
        ai.factions.set_relation(1, 2, AI_RELATION_HOSTILE, true);

        aosoa.spawn_entity_at(
            1500,
            make_pos(0.0, 0.0, use_xy),
            [0.0, 0.0, 0.0, 1.0],
            1.0,
            0.5,
            [0.0; 3],
            0.0,
            0,
            true,
        );
        ai.factions.mark_targetable(1500, 2, true, 2.0);

        for i in 0..1024u32 {
            let x = ((i % 32) as f32 - 15.5) * 1.5;
            let z = ((i / 32) as f32 - 15.5) * 1.5;
            let p = make_pos(x, z, use_xy);
            aosoa.spawn_entity_at(i, p, [0.0, 0.0, 0.0, 1.0], 1.0, 0.4, [0.0; 3], 0.0, 0, true);
            let brain = if i < 32 {
                AI_BRAIN_BEHAVIOR_TREE
            } else {
                AI_BRAIN_CROWD_FSM
            };
            ai.set_agent(
                i,
                0,
                Some(brain),
                1,
                if i < 32 {
                    AI_LOD_FULL as u16
                } else {
                    AI_LOD_AUTO
                },
                0,
                p,
                0.0,
            );
        }

        let mut max_thinks = 0;
        let mut max_los = 0;
        let mut total_thinks = 0;
        let mut saw_saturated = false;
        for tick in 1..=16 {
            arena.reset();
            ai.step_tick(
                &scene,
                Some(&mut nav),
                &mut aosoa,
                &mut arena,
                None,
                Some(&mut events),
                None,
                [0.0; 3],
                1.0 / 60.0,
                tick,
                tick,
            );
            let st = ai.stats();
            max_thinks = max_thinks.max(st.thinks_this_tick);
            max_los = max_los.max(st.los_rays_this_tick);
            total_thinks += st.thinks_this_tick;
            if (ai.info().flags & AI_INFO_FLAG_BUDGET_SATURATED) != 0 {
                saw_saturated = true;
            }
        }
        (
            ai.compute_state_hash(),
            max_thinks,
            max_los,
            total_thinks,
            u32::from(saw_saturated),
        )
    };

    let mob1 = run_preset(AiBudgetConfig::mobile());
    let mob2 = run_preset(AiBudgetConfig::mobile());
    assert_eq!(
        mob1, mob2,
        "Mobile preset must be bit-identical across runs"
    );
    assert!(mob1.1 <= AiBudgetConfig::mobile().ai_think_per_tick);
    assert!(mob1.2 <= AiBudgetConfig::mobile().los_rays_per_tick);

    let ult1 = run_preset(AiBudgetConfig::ultra());
    let ult2 = run_preset(AiBudgetConfig::ultra());
    assert_eq!(ult1, ult2, "Ultra preset must be bit-identical across runs");
    assert!(ult1.1 <= AiBudgetConfig::ultra().ai_think_per_tick);
    assert!(ult1.2 <= AiBudgetConfig::ultra().los_rays_per_tick);
    assert!(
        ult1.3 >= mob1.3,
        "Ultra should process >= thinks than Mobile: ult={} mob={}",
        ult1.3,
        mob1.3
    );
}

#[test]
fn zero_alloc_counting_allocator() {
    let _g = SCENARIO_SERIAL_LOCK
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let mut scene = make_doorway_scene(false);
    let use_xy = scene.ground_axes()[1] == 1;
    let mut nav = setup_nav_slice(&mut scene);
    nav.solver.set_goal(0, 8.0, 0.0, 0, &nav.grid);
    for _ in 0..8 {
        nav.solver.step_build_slice(&nav.grid);
    }

    let mut aosoa = AoSoAWorld::boxed_initialized();
    let mut arena = FrameBumpArena::boxed_zeroed();
    let mut events = GameEventBuffer::zeroed();
    let mut ai = AiWorld::boxed_new();
    ai.budget = AiBudgetConfig::balanced();
    ai.budget.debug_mask = DEBUG_MASK_ALL;
    ai.factions.set_relation(1, 2, AI_RELATION_HOSTILE, true);

    aosoa.spawn_entity_at(
        200,
        make_pos(10.0, 0.0, use_xy),
        [0.0, 0.0, 0.0, 1.0],
        1.0,
        0.5,
        [0.0; 3],
        0.0,
        0,
        true,
    );
    ai.factions.mark_targetable(200, 2, true, 1.0);

    for i in 0..128u32 {
        let pos = make_pos(
            -12.0 + (i % 8) as f32 * 0.8,
            ((i / 8) as f32 - 8.0) * 1.1,
            use_xy,
        );
        aosoa.spawn_entity_at(
            i,
            pos,
            [0.0, 0.0, 0.0, 1.0],
            1.0,
            0.45,
            [0.0; 3],
            0.0,
            0,
            true,
        );
        let brain = match i % 4 {
            0 => AI_BRAIN_BEHAVIOR_TREE,
            1 => AI_BRAIN_UTILITY,
            2 => AI_BRAIN_FSM,
            _ => AI_BRAIN_CROWD_FSM,
        };
        ai.set_agent(
            i,
            (i % 4) as u8,
            Some(brain),
            1,
            AI_LOD_AUTO,
            AI_AGENT_FLAG_NAV | AI_AGENT_FLAG_USES_ATTACK_TOKENS,
            pos,
            30.0,
        );
    }

    // Warm up ticks & ensure TLS cell initialized before strict measurement
    for tick in 1..=5 {
        arena.reset();
        ai.step_tick(
            &scene,
            Some(&mut nav),
            &mut aosoa,
            &mut arena,
            None,
            Some(&mut events),
            None,
            [0.0; 3],
            1.0 / 60.0,
            tick,
            tick,
        );
    }

    COUNTING_ACTIVE.with(|c| c.set(true));
    let a0 = THREAD_ALLOC_CALLS.load(Ordering::SeqCst);
    let r0 = THREAD_REALLOC_CALLS.load(Ordering::SeqCst);

    for tick in 6..=35 {
        arena.reset();
        events.header.count = 0;
        if tick % 5 == 0 {
            let _ = ai.emit_noise(
                GAME_NONE_ENTITY,
                2,
                make_pos(2.0, 0.0, use_xy),
                18.0,
                1,
                tick,
                None,
                &aosoa,
            );
            let _ = ai.request_tactical_query(
                0,
                AI_TACTICAL_QUERY_COVER,
                make_pos(10.0, 0.0, use_xy),
                12.0,
                tick,
            );
            let _ = ai.request_astar_path(1, [10.0, 0.0]);
        }
        ai.step_tick(
            &scene,
            Some(&mut nav),
            &mut aosoa,
            &mut arena,
            None,
            Some(&mut events),
            None,
            [0.0; 3],
            1.0 / 60.0,
            tick,
            tick,
        );
    }

    let a1 = THREAD_ALLOC_CALLS.load(Ordering::SeqCst);
    let r1 = THREAD_REALLOC_CALLS.load(Ordering::SeqCst);
    COUNTING_ACTIVE.with(|c| c.set(false));

    assert_eq!(
        a1 - a0,
        0,
        "Steady-state AI tick allocated {} times!",
        a1 - a0
    );
    assert_eq!(
        r1 - r0,
        0,
        "Steady-state AI tick reallocated {} times!",
        r1 - r0
    );
}

#[test]
fn astar_theta_any_angle() {
    let _g = SCENARIO_SERIAL_LOCK
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let specs = [BoxSpec {
        center: [0.0, 1.0, 0.0],
        half: [1.5, 1.0, 4.5],
        group_id: 0,
        toggleable: false,
    }];
    let blob = build_gcol_from_boxes(&specs);
    let mut scene = StaticScene::from_gcol(&blob).unwrap();
    let use_xy = scene.ground_axes()[1] == 1;
    let mut nav = setup_nav_slice(&mut scene);

    let mut aosoa = AoSoAWorld::boxed_initialized();
    let mut arena = FrameBumpArena::boxed_zeroed();
    let mut events = GameEventBuffer::zeroed();
    let mut ai = AiWorld::boxed_new();
    ai.budget.astar_expansions_per_tick = 16; // Small budget forces multi-tick resumption!

    let start = make_pos(-12.0, -10.0, use_xy);
    aosoa.spawn_entity_at(
        0,
        start,
        [0.0, 0.0, 0.0, 1.0],
        1.0,
        0.45,
        [0.0; 3],
        0.0,
        0,
        true,
    );
    ai.set_agent(
        0,
        1,
        Some(AI_BRAIN_FSM),
        1,
        AI_LOD_FULL as u16,
        0,
        start,
        0.0,
    );

    assert!(ai.request_astar_path(0, [12.0, 10.0]));

    // Tick 1 with tiny 16-expansion ceiling -> must pause cleanly as PENDING
    ai.step_tick(
        &scene,
        Some(&mut nav),
        &mut aosoa,
        &mut arena,
        None,
        Some(&mut events),
        None,
        [0.0; 3],
        1.0 / 60.0,
        1,
        1,
    );
    let rs = ai.hot.rich_slot[0];
    assert_eq!(ai.rich.get(rs).unwrap().astar_state, ASTAR_STATUS_PENDING);
    assert!(ai.stats().astar_expansions_this_tick <= 16);

    // Resume across ticks until READY
    let mut ready = false;
    for tick in 2..=64 {
        arena.reset();
        ai.step_tick(
            &scene,
            Some(&mut nav),
            &mut aosoa,
            &mut arena,
            None,
            Some(&mut events),
            None,
            [0.0; 3],
            1.0 / 60.0,
            tick,
            tick,
        );
        if ai.rich.get(rs).unwrap().astar_state == ASTAR_STATUS_READY {
            ready = true;
            break;
        }
    }
    assert!(
        ready,
        "Resumable A*/Theta* failed to finish path within 64 ticks"
    );

    let r = ai.rich.get(rs).unwrap();
    assert!(
        r.astar_wp_count >= 1 && r.astar_wp_count <= 5,
        "Theta* should produce concise any-angle waypoints, got {}",
        r.astar_wp_count
    );
    // Verify Theta* line-of-sight validity for every segment
    let p_cur = ground_xz(aosoa.entity_position(0), use_xy);
    let mut prev = p_cur;
    for &wp in &r.astar_waypoints[(r.astar_wp_cursor as usize)..(r.astar_wp_count as usize)] {
        assert!(
            nav.grid.grid_line_of_sight(prev[0], prev[1], wp[0], wp[1]),
            "Theta* segment {prev:?} -> {wp:?} crossed a wall!"
        );
        prev = wp;
    }
}
