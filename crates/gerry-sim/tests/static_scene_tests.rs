//! Integration tests for `StaticScene`, GCOL v1 container validation (`0..=11`),
//! thickness acoustics parity, group toggle wake-sleeping, CCD projectile stress,
//! and S0/G4 dynamic rigid-body pool across `dim3` and `dim2`.

#[cfg(all(feature = "dim2", not(feature = "dim3")))]
use gerry_abi::GCOL_SHAPE_CONVEX_POLY2D;
#[cfg(all(feature = "dim2", not(feature = "dim3")))]
use gerry_abi::GCOL_SHAPE_FLAG_CLOSED;
use gerry_abi::{
    gcol_compute_blob_hash, DynamicShapeSpec, GcolBox, GcolHeader, GcolMaterial, GcolSectionEntry,
    GcolShape, DYNAMIC_SHAPE_BOX, DYNAMIC_SHAPE_SPHERE, GCOL_FLAG_DIM2, GCOL_HEADER_BYTES,
    GCOL_MAGIC, GCOL_MAT_FLAG_ENCLOSURE_WALL, GCOL_MAX_BLOB_BYTES, GCOL_NO_BOX_REF, GCOL_SHAPE_BOX,
    GCOL_SHAPE_FLAG_ACOUSTIC, GCOL_SHAPE_FLAG_AXIS_ALIGNED, GCOL_SHAPE_FLAG_PHYS,
    GCOL_SHAPE_FLAG_TOGGLEABLE, GCOL_SHAPE_POLYLINE2D, GCOL_SHAPE_TRIMESH, GCOL_STATUS_BAD_HASH,
    GCOL_STATUS_BAD_INDEX, GCOL_STATUS_BAD_MAGIC, GCOL_STATUS_BAD_SECTION, GCOL_STATUS_BAD_VERSION,
    GCOL_STATUS_DEGENERATE, GCOL_STATUS_DIM_MISMATCH, GCOL_STATUS_LIMIT_EXCEEDED,
    GCOL_STATUS_NON_FINITE, GCOL_STATUS_OK, GCOL_STATUS_SIZE_MISMATCH, GCOL_TAG_BOXS,
    GCOL_TAG_INDX, GCOL_TAG_MATL, GCOL_TAG_SHAP, GCOL_TAG_VERT, GCOL_VERSION_MAJOR,
};
#[cfg(feature = "dim3")]
use gerry_abi::{GCOL_SHAPE_FLAG_CLOSED, GCOL_SHAPE_FLAG_SMOOTH, GCOL_SHAPE_HULL};
use gerry_sim::acoustics::{apply_thickness_absorption, probe_5ray_cross_aperture};
use gerry_sim::aosoa::AoSoAWorld;
use gerry_sim::physics::{
    build_static_scene_boxes, DefaultPhysicsBackend, PhysicsBackend, PhysicsCollisionEvent,
};
use gerry_sim::static_scene::StaticScene;
use gerry_sim::{
    sim_init, sim_last_acoustic_rays_cast, sim_scene_clear, sim_scene_commit, sim_scene_group_set,
    sim_scene_hash_hi, sim_scene_hash_lo, sim_scene_info_ptr, sim_scene_stage_alloc,
    sim_static_collider_count, sim_step_frame,
};
use glam::Vec3;
use std::panic::catch_unwind;
use std::sync::Mutex;

static C_ABI_LOCK: Mutex<()> = Mutex::new(());

fn pod_bytes<T: Copy>(val: &T) -> &[u8] {
    unsafe {
        core::slice::from_raw_parts((val as *const T) as *const u8, core::mem::size_of::<T>())
    }
}

fn align16(v: usize) -> usize {
    (v + 15) & !15
}

fn build_gcol_blob(
    flags: u32,
    materials: &[GcolMaterial],
    shapes: &[GcolShape],
    boxes: &[GcolBox],
    verts_f32: &[f32],
    indices: &[u16],
) -> Vec<u8> {
    let mut sections: Vec<(u32, u32, Vec<u8>)> = Vec::new();

    let mut mat_bytes = Vec::with_capacity(materials.len() * GcolMaterial::SIZE);
    for m in materials {
        mat_bytes.extend_from_slice(pod_bytes(m));
    }
    sections.push((GCOL_TAG_MATL, materials.len() as u32, mat_bytes));

    let mut shap_bytes = Vec::with_capacity(shapes.len() * GcolShape::SIZE);
    for s in shapes {
        shap_bytes.extend_from_slice(pod_bytes(s));
    }
    sections.push((GCOL_TAG_SHAP, shapes.len() as u32, shap_bytes));

    if !boxes.is_empty() {
        let mut box_bytes = Vec::with_capacity(boxes.len() * GcolBox::SIZE);
        for b in boxes {
            box_bytes.extend_from_slice(pod_bytes(b));
        }
        sections.push((GCOL_TAG_BOXS, boxes.len() as u32, box_bytes));
    }

    if !verts_f32.is_empty() {
        let is_dim2 = (flags & GCOL_FLAG_DIM2) != 0;
        let stride_floats = if is_dim2 { 2 } else { 3 };
        let v_count = (verts_f32.len() / stride_floats) as u32;
        let mut v_bytes = Vec::with_capacity(align16(verts_f32.len() * 4));
        for &f in verts_f32 {
            v_bytes.extend_from_slice(&f.to_le_bytes());
        }
        v_bytes.resize(align16(v_bytes.len()), 0);
        sections.push((GCOL_TAG_VERT, v_count, v_bytes));
    }

    if !indices.is_empty() {
        let mut i_bytes = Vec::with_capacity(align16(indices.len() * 2));
        for &idx in indices {
            i_bytes.extend_from_slice(&idx.to_le_bytes());
        }
        i_bytes.resize(align16(i_bytes.len()), 0);
        sections.push((GCOL_TAG_INDX, indices.len() as u32, i_bytes));
    }

    let dir_start = GCOL_HEADER_BYTES;
    let dir_bytes = sections.len() * GcolSectionEntry::SIZE;
    let mut cursor = align16(dir_start + dir_bytes);

    let mut entries = Vec::with_capacity(sections.len());
    for (tag, count, data) in &sections {
        entries.push(GcolSectionEntry {
            tag: *tag,
            offset: cursor as u32,
            size: data.len() as u32,
            count: *count,
        });
        cursor = align16(cursor + data.len());
    }

    let mut blob = vec![0u8; cursor];
    let hdr = GcolHeader {
        magic: GCOL_MAGIC,
        version_major: GCOL_VERSION_MAJOR,
        version_minor: 0,
        flags,
        section_count: entries.len() as u16,
        header_bytes: GCOL_HEADER_BYTES as u16,
        total_bytes: cursor as u32,
        shape_count: shapes.len() as u32,
        world_aabb_min: [-200.0, -2.0, -200.0],
        world_aabb_max: [200.0, 20.0, 200.0],
        payload_hash: 0,
        cook_info: 0,
        _reserved: 0,
    };
    blob[..GCOL_HEADER_BYTES].copy_from_slice(pod_bytes(&hdr));

    for (i, e) in entries.iter().enumerate() {
        let off = dir_start + i * GcolSectionEntry::SIZE;
        blob[off..off + GcolSectionEntry::SIZE].copy_from_slice(pod_bytes(e));
        let start = e.offset as usize;
        blob[start..start + sections[i].2.len()].copy_from_slice(&sections[i].2);
    }

    let hash = gcol_compute_blob_hash(&blob);
    blob[48..56].copy_from_slice(&hash.to_le_bytes());
    blob
}

fn default_valid_box_gcol() -> Vec<u8> {
    let mat = GcolMaterial {
        name_hash: 1,
        absorption_u16: 32_768,
        tau_mm: 0,
        friction_u8: 75,
        restitution_u8: 51,
        mat_flags: GCOL_MAT_FLAG_ENCLOSURE_WALL,
        surface_class: 2,
        _reserved: 0,
    };
    let floor = GcolBox {
        center: [0.0, -1.0, 0.0],
        half_extents: [200.0, 1.0, 200.0],
        quat_xyzw: [0.0, 0.0, 0.0, 1.0],
        angle_rad: 0.0,
        _reserved: 0,
    };
    let door = GcolBox {
        center: [0.0, 2.0, 0.0],
        half_extents: [2.0, 2.0, 0.5],
        quat_xyzw: [0.0, 0.0, 0.0, 1.0],
        angle_rad: 0.0,
        _reserved: 0,
    };
    let s0 = GcolShape {
        name_hash: 10,
        kind: GCOL_SHAPE_BOX,
        material_id: 0,
        flags: GCOL_SHAPE_FLAG_PHYS | GCOL_SHAPE_FLAG_ACOUSTIC | GCOL_SHAPE_FLAG_AXIS_ALIGNED,
        group_id: 0,
        vert_first: 0,
        vert_count: 0,
        idx_first: 0,
        idx_count: 0,
        box_ref: 0,
        thickness_override_mm: 0,
        _reserved0: 0,
        aabb_min: [-200.0, -2.0, -200.0],
        aabb_max: [200.0, 0.0, 200.0],
        _reserved1: 0,
    };
    let s1 = GcolShape {
        name_hash: 11,
        kind: GCOL_SHAPE_BOX,
        material_id: 0,
        flags: GCOL_SHAPE_FLAG_PHYS
            | GCOL_SHAPE_FLAG_ACOUSTIC
            | GCOL_SHAPE_FLAG_AXIS_ALIGNED
            | GCOL_SHAPE_FLAG_TOGGLEABLE,
        group_id: 3,
        vert_first: 0,
        vert_count: 0,
        idx_first: 0,
        idx_count: 0,
        box_ref: 1,
        thickness_override_mm: 0,
        _reserved0: 0,
        aabb_min: [-2.0, 0.0, -0.5],
        aabb_max: [2.0, 4.0, 0.5],
        _reserved1: 0,
    };
    build_gcol_blob(0, &[mat], &[s0, s1], &[floor, door], &[], &[])
}

fn commit_via_c_abi(blob: &[u8]) -> u32 {
    let ptr = sim_scene_stage_alloc(blob.len() as u32);
    assert!(!ptr.is_null());
    unsafe {
        core::ptr::copy_nonoverlapping(blob.as_ptr(), ptr, blob.len());
    }
    sim_scene_commit(blob.len() as u32)
}

#[test]
fn gcol_v1_validation_status_codes_and_20k_mutation_fuzz_never_panics() {
    let _g = C_ABI_LOCK.lock().unwrap();
    sim_scene_clear();

    let valid = default_valid_box_gcol();
    assert_eq!(commit_via_c_abi(&valid), GCOL_STATUS_OK);
    let info = unsafe { *sim_scene_info_ptr() };
    assert_eq!(info.status, GCOL_STATUS_OK);
    assert_ne!(sim_scene_hash_lo() | sim_scene_hash_hi(), 0);

    // 1: BAD_MAGIC
    let mut bad_magic = valid.clone();
    bad_magic[0] ^= 0xFF;
    assert_eq!(
        StaticScene::from_gcol(&bad_magic).err(),
        Some(GCOL_STATUS_BAD_MAGIC)
    );

    // 2: BAD_VERSION
    let mut bad_ver = valid.clone();
    bad_ver[4] = 99;
    let h = gcol_compute_blob_hash(&bad_ver);
    bad_ver[48..56].copy_from_slice(&h.to_le_bytes());
    assert_eq!(
        StaticScene::from_gcol(&bad_ver).err(),
        Some(GCOL_STATUS_BAD_VERSION)
    );

    // 3: SIZE_MISMATCH
    assert_eq!(
        StaticScene::from_gcol(&valid[..32]).err(),
        Some(GCOL_STATUS_SIZE_MISMATCH)
    );
    assert_eq!(sim_scene_commit(0), GCOL_STATUS_SIZE_MISMATCH);

    // 4: BAD_HASH
    let mut bad_hash = valid.clone();
    bad_hash[48] ^= 0x01;
    assert_eq!(
        StaticScene::from_gcol(&bad_hash).err(),
        Some(GCOL_STATUS_BAD_HASH)
    );

    // 5: BAD_SECTION (unaligned section offset)
    let mut bad_sec = valid.clone();
    bad_sec[64 + 8] |= 1;
    let h = gcol_compute_blob_hash(&bad_sec);
    bad_sec[48..56].copy_from_slice(&h.to_le_bytes());
    assert_eq!(
        StaticScene::from_gcol(&bad_sec).err(),
        Some(GCOL_STATUS_BAD_SECTION)
    );

    // 6: LIMIT_EXCEEDED (`> GCOL_MAX_BLOB_BYTES` in stage_alloc)
    assert!(sim_scene_stage_alloc((GCOL_MAX_BLOB_BYTES as u32) + 16).is_null());
    assert_eq!(
        unsafe { (*sim_scene_info_ptr()).status },
        GCOL_STATUS_LIMIT_EXCEEDED
    );

    // 7: DIM_MISMATCH
    let dim_mismatch = build_gcol_blob(
        if cfg!(feature = "dim3") {
            GCOL_FLAG_DIM2
        } else {
            0
        },
        &[GcolMaterial::zeroed()],
        &[GcolShape {
            kind: if cfg!(feature = "dim3") {
                GCOL_SHAPE_POLYLINE2D
            } else {
                GCOL_SHAPE_TRIMESH
            },
            box_ref: GCOL_NO_BOX_REF,
            ..GcolShape::zeroed()
        }],
        &[],
        if cfg!(feature = "dim3") {
            &[0.0, 0.0, 1.0, 0.0]
        } else {
            &[0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0]
        },
        if cfg!(feature = "dim3") {
            &[]
        } else {
            &[0, 1, 2]
        },
    );
    assert_eq!(
        StaticScene::from_gcol(&dim_mismatch).err(),
        Some(GCOL_STATUS_DIM_MISMATCH)
    );

    // 8: BAD_INDEX (invalid material_id)
    let bad_idx = build_gcol_blob(
        0,
        &[GcolMaterial::zeroed()],
        &[GcolShape {
            kind: GCOL_SHAPE_BOX,
            material_id: 5,
            box_ref: 0,
            aabb_min: [-1.0; 3],
            aabb_max: [1.0; 3],
            ..GcolShape::zeroed()
        }],
        &[GcolBox {
            center: [0.0; 3],
            half_extents: [1.0; 3],
            quat_xyzw: [0.0, 0.0, 0.0, 1.0],
            ..GcolBox::zeroed()
        }],
        &[],
        &[],
    );
    assert_eq!(
        StaticScene::from_gcol(&bad_idx).err(),
        Some(GCOL_STATUS_BAD_INDEX)
    );

    // 9: NON_FINITE
    let non_fin = build_gcol_blob(
        0,
        &[GcolMaterial::zeroed()],
        &[GcolShape {
            kind: GCOL_SHAPE_BOX,
            material_id: 0,
            box_ref: 0,
            aabb_min: [-1.0; 3],
            aabb_max: [1.0; 3],
            ..GcolShape::zeroed()
        }],
        &[GcolBox {
            center: [f32::NAN, 0.0, 0.0],
            half_extents: [1.0; 3],
            quat_xyzw: [0.0, 0.0, 0.0, 1.0],
            ..GcolBox::zeroed()
        }],
        &[],
        &[],
    );
    assert_eq!(
        StaticScene::from_gcol(&non_fin).err(),
        Some(GCOL_STATUS_NON_FINITE)
    );

    // 10: DEGENERATE (zero half_extents)
    let degen = build_gcol_blob(
        0,
        &[GcolMaterial::zeroed()],
        &[GcolShape {
            kind: GCOL_SHAPE_BOX,
            material_id: 0,
            box_ref: 0,
            aabb_min: [0.0; 3],
            aabb_max: [0.0; 3],
            ..GcolShape::zeroed()
        }],
        &[GcolBox {
            center: [0.0; 3],
            half_extents: [0.0; 3],
            quat_xyzw: [0.0, 0.0, 0.0, 1.0],
            ..GcolBox::zeroed()
        }],
        &[],
        &[],
    );
    assert_eq!(
        StaticScene::from_gcol(&degen).err(),
        Some(GCOL_STATUS_DEGENERATE)
    );

    // 20,000-mutation fuzz-lite over valid blob + recomputed hashes: ZERO panics allowed!
    let mut rng = 0x9E37_79B9_7F4A_7C15u64;
    let mut buf = valid.clone();
    for iter in 0..20_000usize {
        rng = rng.wrapping_mul(6_364_136_223_846_793_005).wrapping_add(1);
        buf.copy_from_slice(&valid);
        let pos = (rng as usize) % buf.len();
        buf[pos] ^= ((rng >> 16) as u8).max(1);
        if (iter & 1) == 0 {
            let h = gcol_compute_blob_hash(&buf);
            buf[48..56].copy_from_slice(&h.to_le_bytes());
        }
        let res = catch_unwind(|| StaticScene::from_gcol(&buf));
        assert!(
            res.is_ok(),
            "StaticScene::from_gcol panicked on mutation {iter}"
        );
    }

    sim_scene_clear();
}

#[test]
fn default_arena_static_scene_bitwise_acoustic_and_c_abi_compatibility() {
    let _g = C_ABI_LOCK.lock().unwrap();
    sim_scene_clear();
    sim_init();
    assert_eq!(sim_static_collider_count(), 24);
    assert_eq!(sim_scene_hash_lo(), 0);
    assert_eq!(sim_scene_hash_hi(), 0);

    let pkts = sim_step_frame(1.0 / 60.0);
    assert!(pkts > 0);
    assert!(sim_last_acoustic_rays_cast() <= 200);

    let boxes = build_static_scene_boxes();
    let scene = StaticScene::from_default_boxes(&boxes);
    let mut backend = DefaultPhysicsBackend::new();
    backend.init_static_scene(&scene);

    // Default boxes use `tau_mm == 0` -> zero thickness surcharge and exact base absorption
    let p_pillar = probe_5ray_cross_aperture(
        &backend,
        Vec3::new(15.0, 2.0, 0.0),
        Vec3::new(27.0, 1.8, 0.0),
    );
    assert_eq!(p_pillar.rays_cast, 5);
    assert!(p_pillar.obstruction > 0.5 && p_pillar.occlusion < 0.25);

    let p_chamber = probe_5ray_cross_aperture(
        &backend,
        Vec3::new(30.0, 2.0, -45.0),
        Vec3::new(30.0, 2.0, -30.0),
    );
    assert_eq!(p_chamber.rays_cast, 5);
    assert!(p_chamber.occlusion > 0.5, "got occ={}", p_chamber.occlusion);
    assert_eq!(apply_thickness_absorption(0.72, 2.0, 0.0), 0.72);
    // Bitwise equivalence check between `from_default_boxes` and legacy `DefaultPhysicsBackend` physics
    let mut legacy_backend = DefaultPhysicsBackend::new();
    let mut a1 = AoSoAWorld::boxed_initialized();
    let mut a2 = AoSoAWorld::boxed_initialized();
    backend.init_static_scene(&scene);
    backend.populate_stress_bodies(&mut a1);
    legacy_backend.init_stress_world(&boxes, &mut a2);
    for _ in 0..8 {
        backend.step_and_sync_awake(1.0 / 60.0, &mut a1);
        legacy_backend.step_and_sync_awake(1.0 / 60.0, &mut a2);
    }
    for eid in [0u32, 64, 65, 100, 1500, 2500] {
        assert_eq!(a1.entity_position(eid), a2.entity_position(eid));
    }
}

#[test]
fn door_toggle_wakes_sleeping_bodies_and_clears_occlusion() {
    let _g = C_ABI_LOCK.lock().unwrap();
    sim_scene_clear();

    let blob = default_valid_box_gcol();
    assert_eq!(commit_via_c_abi(&blob), GCOL_STATUS_OK);
    sim_init();
    assert_eq!(sim_static_collider_count(), 2);

    // Put a backend-direct test checking resting sleeping body wake-on-disable
    let scene = StaticScene::from_gcol(&blob).expect("valid");
    let mut backend = DefaultPhysicsBackend::new();
    let mut aosoa = AoSoAWorld::boxed_initialized();
    backend.init_static_scene_with_capacity(&scene, 8);
    let spec = DynamicShapeSpec {
        kind: DYNAMIC_SHAPE_BOX,
        phys_material: 0,
        cohort_bucket: 0,
        flags: 0,
        half_extents: [0.4, 0.4, 0.4],
        density: 1.0,
        friction: 0.5,
        restitution: 0.1,
        collision_groups_u32: 0,
    };
    backend.init_dynamic_body_pool(4, &[spec]);

    // Spawn body resting right on top of toggleable door slab (door top y = 4.0, body half y = 0.4 -> y = 4.4)
    assert!(backend.activate_pooled_body(
        0,
        0,
        [0.0, 4.4, 0.0],
        [0.0, 0.0, 0.0, 1.0],
        false,
        false
    ));
    aosoa.spawn_entity_at(
        0,
        [0.0, 4.4, 0.0],
        [0.0, 0.0, 0.0, 1.0],
        1.0,
        0.5,
        [0.0; 3],
        0.0,
        0,
        true,
    );
    for _ in 0..90 {
        backend.step_and_sync_awake(1.0 / 60.0, &mut aosoa);
    }
    let y_resting = aosoa.entity_position(0)[1];
    assert!(
        y_resting > 4.2,
        "Body should be supported by door slab, y={y_resting}"
    );

    // Disable door group 3 -> wakes sleeping body so it immediately drops toward floor y=0.4!
    assert!(backend.set_static_group_enabled(3, false, 0));
    for _ in 0..60 {
        backend.step_and_sync_awake(1.0 / 60.0, &mut aosoa);
    }
    let y_after = aosoa.entity_position(0)[1];
    assert!(
        y_after < y_resting - 1.5,
        "Body failed to wake and fall: {y_resting} -> {y_after}"
    );

    // Verify C-ABI door toggle updates SceneInfo epoch
    let ep0 = unsafe { (*sim_scene_info_ptr()).epoch };
    sim_scene_group_set(3, 0, 0);
    let ep1 = unsafe { (*sim_scene_info_ptr()).epoch };
    assert!(ep1 > ep0);

    sim_scene_clear();
    sim_init();
}

#[cfg(feature = "dim3")]
#[test]
fn dim3_trimesh_hull_thickness_parity_and_1000_shot_ccd() {
    let mat_thick = GcolMaterial {
        name_hash: 2,
        absorption_u16: 13_107, // ~0.20
        tau_mm: 400,            // 0.4 m
        friction_u8: 75,
        restitution_u8: 25,
        mat_flags: GCOL_MAT_FLAG_ENCLOSURE_WALL,
        surface_class: 2,
        _reserved: 0,
    };

    // Build closed box mesh matching `half_extents = [2.0, 3.0, 0.3]` centered at (0, 3, 0)
    let hx = 2.0f32;
    let hy = 3.0f32;
    let cy = 3.0f32;
    let hz = 0.3f32;
    #[rustfmt::skip]
    let verts = [
        -hx, cy - hy, -hz,  hx, cy - hy, -hz,  hx, cy + hy, -hz, -hx, cy + hy, -hz,
        -hx, cy - hy,  hz,  hx, cy - hy,  hz,  hx, cy + hy,  hz, -hx, cy + hy,  hz,
    ];
    #[rustfmt::skip]
    let tris: [u16; 36] = [
        0, 2, 1, 0, 3, 2, // -Z
        4, 5, 6, 4, 6, 7, // +Z
        0, 4, 7, 0, 7, 3, // -X
        1, 2, 6, 1, 6, 5, // +X
        0, 1, 5, 0, 5, 4, // -Y
        3, 7, 6, 3, 6, 2, // +Y
    ];

    let blob_box = build_gcol_blob(
        0,
        &[mat_thick],
        &[GcolShape {
            name_hash: 1,
            kind: GCOL_SHAPE_BOX,
            material_id: 0,
            flags: GCOL_SHAPE_FLAG_PHYS | GCOL_SHAPE_FLAG_ACOUSTIC | GCOL_SHAPE_FLAG_AXIS_ALIGNED,
            box_ref: 0,
            aabb_min: [-hx, 0.0, -hz],
            aabb_max: [hx, 6.0, hz],
            ..GcolShape::zeroed()
        }],
        &[GcolBox {
            center: [0.0, cy, 0.0],
            half_extents: [hx, hy, hz],
            quat_xyzw: [0.0, 0.0, 0.0, 1.0],
            ..GcolBox::zeroed()
        }],
        &[],
        &[],
    );

    let blob_mesh = build_gcol_blob(
        0,
        &[mat_thick],
        &[GcolShape {
            name_hash: 2,
            kind: GCOL_SHAPE_TRIMESH,
            material_id: 0,
            flags: GCOL_SHAPE_FLAG_PHYS
                | GCOL_SHAPE_FLAG_ACOUSTIC
                | GCOL_SHAPE_FLAG_CLOSED
                | GCOL_SHAPE_FLAG_SMOOTH,
            vert_first: 0,
            vert_count: 8,
            idx_first: 0,
            idx_count: 36,
            box_ref: GCOL_NO_BOX_REF,
            aabb_min: [-hx, 0.0, -hz],
            aabb_max: [hx, 6.0, hz],
            ..GcolShape::zeroed()
        }],
        &[],
        &verts,
        &tris,
    );

    let blob_hull = build_gcol_blob(
        0,
        &[mat_thick],
        &[GcolShape {
            name_hash: 3,
            kind: GCOL_SHAPE_HULL,
            material_id: 0,
            flags: GCOL_SHAPE_FLAG_PHYS | GCOL_SHAPE_FLAG_ACOUSTIC | GCOL_SHAPE_FLAG_CLOSED,
            vert_first: 0,
            vert_count: 8,
            idx_first: 0,
            idx_count: 36,
            box_ref: GCOL_NO_BOX_REF,
            aabb_min: [-hx, 0.0, -hz],
            aabb_max: [hx, 6.0, hz],
            ..GcolShape::zeroed()
        }],
        &[],
        &verts,
        &tris,
    );

    let sc_box = StaticScene::from_gcol(&blob_box).unwrap();
    let sc_mesh = StaticScene::from_gcol(&blob_mesh).unwrap();
    let sc_hull = StaticScene::from_gcol(&blob_hull).unwrap();

    let (hb, cb) =
        sc_box.cast_acoustic_ray_with_thickness([0.0, 2.0, 3.0], [0.0, 0.0, -1.0], 10.0, true);
    let (hm, cm) =
        sc_mesh.cast_acoustic_ray_with_thickness([0.0, 2.0, 3.0], [0.0, 0.0, -1.0], 10.0, true);
    let (hh, ch) =
        sc_hull.cast_acoustic_ray_with_thickness([0.0, 2.0, 3.0], [0.0, 0.0, -1.0], 10.0, true);

    assert_eq!(cb, 1); // Box uses 0 extra casts
    assert_eq!(ch, 2); // Hull uses +1 reversed cast
    assert!((2..=4).contains(&cm)); // TriMesh uses <= 3 extra casts
    let (hb, hm, hh) = (hb.unwrap(), hm.unwrap(), hh.unwrap());
    assert!((hb.thickness_m - 0.6).abs() < 1e-4);
    assert!((hm.thickness_m - 0.6).abs() < 1e-4);
    assert!((hh.thickness_m - 0.6).abs() < 1e-4);
    assert!((hb.absorption - hm.absorption).abs() < 1e-4);
    assert!((hb.absorption - hh.absorption).abs() < 1e-4);

    // 1000-shot CCD test against thin TriMesh wall -> fire in 64-shot waves across 16 steps!
    let mut backend = DefaultPhysicsBackend::new();
    let mut aosoa = AoSoAWorld::boxed_initialized();
    backend.init_static_scene(&sc_mesh);
    backend.populate_stress_bodies(&mut aosoa);
    let mut fired = 0u32;
    while fired < 1000 {
        for _ in 0..16 {
            let pid = backend.fire_projectile([0.0, 2.0, 3.0], [0.0, 0.0, -80.0], &mut aosoa);
            fired += 1;
            let p = aosoa.entity_position(pid);
            assert!(p[0].is_finite() && p[1].is_finite() && p[2].is_finite());
        }
        backend.step_and_sync_awake(1.0 / 60.0, &mut aosoa);
        for eid in 0..64u32 {
            let p = aosoa.entity_position(eid);
            assert!(
                p[0].is_finite() && p[1].is_finite() && p[2].is_finite(),
                "shot {fired} NaN"
            );
        }
    }
}

#[cfg(all(feature = "dim2", not(feature = "dim3")))]
#[test]
fn dim2_gcol_polyline_convex_poly_and_xy_acoustics() {
    let mat = GcolMaterial {
        name_hash: 1,
        absorption_u16: 52_428,
        tau_mm: 200,
        friction_u8: 60,
        restitution_u8: 30,
        mat_flags: GCOL_MAT_FLAG_ENCLOSURE_WALL,
        surface_class: 2,
        _reserved: 0,
    };
    let verts = [
        -1.0f32, -1.0, 1.0, -1.0, 1.0, 1.0, -1.0, 1.0, // Convex box poly
        -5.0, -2.0, 5.0, -2.0, // Floor polyline
    ];
    let idx = [0u16, 1];
    let s_poly = GcolShape {
        name_hash: 1,
        kind: GCOL_SHAPE_CONVEX_POLY2D,
        material_id: 0,
        flags: GCOL_SHAPE_FLAG_PHYS | GCOL_SHAPE_FLAG_ACOUSTIC | GCOL_SHAPE_FLAG_CLOSED,
        vert_first: 0,
        vert_count: 4,
        idx_first: 0,
        idx_count: 0,
        box_ref: GCOL_NO_BOX_REF,
        aabb_min: [-1.0, -1.0, 0.0],
        aabb_max: [1.0, 1.0, 0.0],
        ..GcolShape::zeroed()
    };
    let s_line = GcolShape {
        name_hash: 2,
        kind: GCOL_SHAPE_POLYLINE2D,
        material_id: 0,
        flags: GCOL_SHAPE_FLAG_PHYS | GCOL_SHAPE_FLAG_ACOUSTIC,
        vert_first: 4,
        vert_count: 2,
        idx_first: 0,
        idx_count: 2,
        box_ref: GCOL_NO_BOX_REF,
        aabb_min: [-5.0, -2.0, 0.0],
        aabb_max: [5.0, -2.0, 0.0],
        ..GcolShape::zeroed()
    };
    let blob = build_gcol_blob(GCOL_FLAG_DIM2, &[mat], &[s_poly, s_line], &[], &verts, &idx);
    let scene = StaticScene::from_gcol(&blob).expect("dim2 gcol");
    assert_eq!(scene.ground_axes(), [0, 1]);

    let mut backend = DefaultPhysicsBackend::new();
    backend.init_static_scene_with_capacity(&scene, 16);
    assert_eq!(backend.ground_axes(), [0, 1]);

    let probe = probe_5ray_cross_aperture(
        &backend,
        Vec3::new(-4.0, 0.0, 0.0),
        Vec3::new(4.0, 0.0, 0.0),
    );
    assert!(probe.rays_cast >= 3 && probe.rays_cast <= 6);
    assert!(probe.obstruction > 0.5);
}

#[test]
fn body_pool_and_collision_events_round_trip() {
    let boxes = build_static_scene_boxes();
    let scene = StaticScene::from_default_boxes(&boxes);
    let mut backend = DefaultPhysicsBackend::new();
    let mut aosoa = AoSoAWorld::boxed_initialized();
    backend.init_static_scene_with_capacity(&scene, 32);

    let specs = [
        DynamicShapeSpec {
            kind: DYNAMIC_SHAPE_SPHERE,
            phys_material: 0,
            cohort_bucket: 0,
            flags: 0,
            half_extents: [0.5, 0.5, 0.5],
            density: 1.0,
            friction: 0.4,
            restitution: 0.5,
            collision_groups_u32: 0,
        },
        DynamicShapeSpec {
            kind: DYNAMIC_SHAPE_BOX,
            phys_material: 0,
            cohort_bucket: 1,
            flags: 0,
            half_extents: [0.5, 0.5, 0.5],
            density: 2.0,
            friction: 0.6,
            restitution: 0.2,
            collision_groups_u32: 0,
        },
    ];
    backend.init_dynamic_body_pool(16, &specs);
    assert_eq!(backend.total_dynamic_bodies(), 16);

    assert!(backend.activate_pooled_body(0, 0, [0.0, 1.0, 0.0], [0.0, 0.0, 0.0, 1.0], true, false));
    assert!(backend.set_body_velocity(0, Some([0.0, -12.0, 0.0]), None));
    assert!(backend.apply_body_impulse(0, [0.0, -4.0, 0.0], None));
    assert!(backend.activate_pooled_body(
        1,
        1,
        [0.0, 10.0, 0.0],
        [0.0, 0.0, 0.0, 1.0],
        false,
        false
    ));

    let mut events: Vec<PhysicsCollisionEvent> = Vec::with_capacity(64);
    for _ in 0..30 {
        backend.step_and_sync_awake(1.0 / 60.0, &mut aosoa);
        backend.drain_collision_events(&mut events);
    }
    assert!(
        events.iter().any(|e| e.entity_a == 0 || e.entity_b == 0),
        "Expected floor collision event for entity 0"
    );

    assert!(backend.teleport_pooled_body(0, [4.0, 4.0, 0.0], [0.0, 0.0, 0.0, 1.0], true));
    assert!(backend.deactivate_pooled_body(0));
    assert!(backend.deactivate_pooled_body(1));
    backend.set_gravity([0.0, -4.0, 0.0]);
    backend.step_and_sync_awake(1.0 / 60.0, &mut aosoa);
    assert_eq!(backend.awake_body_count(), 0);
}

// ============================================================================
// Fast Generic Static Raycasts (`raycast_closest` / `raycast_any` / `segment_blocked`)
// ============================================================================

fn lcg_unit(state: &mut u64) -> f32 {
    *state = state
        .wrapping_mul(6_364_136_223_846_793_005)
        .wrapping_add(1_442_695_040_888_963_407);
    ((*state >> 40) as u32 as f32) * (1.0 / (1u32 << 24) as f32)
}

/// Brute-force reference over every enabled shape's world AABB (exact for the all-box default arena).
fn brute_force_closest_aabb(
    scene: &StaticScene,
    origin: [f32; 3],
    dir: [f32; 3],
    max_dist: f32,
    flags_mask: u16,
    exclude_group: u16,
) -> Option<f32> {
    let mut best: Option<f32> = None;
    for (idx, s) in scene.shapes().iter().enumerate() {
        if !scene.is_shape_enabled(idx) || (s.flags & flags_mask) == 0 {
            continue;
        }
        if exclude_group != 0 && s.group_id == exclude_group {
            continue;
        }
        if let Some(t) =
            gerry_sim::physics::ray_intersect_aabb_3d(origin, dir, s.aabb_min, s.aabb_max, max_dist)
        {
            best = Some(best.map_or(t, |b: f32| b.min(t)));
        }
    }
    best
}

fn seg_dir_and_len(a: [f32; 3], b: [f32; 3]) -> ([f32; 3], f32) {
    let d = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
    let dist = (d[0] * d[0] + d[1] * d[1] + d[2] * d[2]).sqrt();
    let inv = 1.0 / dist;
    ([d[0] * inv, d[1] * inv, d[2] * inv], dist)
}

#[test]
fn raycast_any_closest_and_segment_parity_vs_brute_force_on_default_arena() {
    let boxes = build_static_scene_boxes();
    let scene = StaticScene::from_default_boxes(&boxes);
    let mut rng = 0x1234_5678_9ABC_DEF0u64;
    let (mut hits, mut misses) = (0u32, 0u32);

    for _ in 0..4000 {
        let origin = [
            (lcg_unit(&mut rng) * 2.0 - 1.0) * 80.0,
            0.2 + lcg_unit(&mut rng) * 14.0,
            (lcg_unit(&mut rng) * 2.0 - 1.0) * 80.0,
        ];
        let raw = [
            lcg_unit(&mut rng) * 2.0 - 1.0,
            (lcg_unit(&mut rng) * 2.0 - 1.0) * 0.35,
            lcg_unit(&mut rng) * 2.0 - 1.0,
        ];
        let len = (raw[0] * raw[0] + raw[1] * raw[1] + raw[2] * raw[2]).sqrt();
        if len < 1.0e-3 {
            continue;
        }
        let dir = [raw[0] / len, raw[1] / len, raw[2] / len];
        let max_dist = 5.0 + lcg_unit(&mut rng) * 120.0;

        let closest = scene.raycast_closest(origin, dir, max_dist, GCOL_SHAPE_FLAG_PHYS, 0);
        let any = scene.raycast_any(origin, dir, max_dist, GCOL_SHAPE_FLAG_PHYS, 0);
        assert_eq!(
            any,
            closest.is_some(),
            "raycast_any must equal raycast_closest().is_some() (o={origin:?}, d={dir:?})"
        );

        let bf = brute_force_closest_aabb(&scene, origin, dir, max_dist, GCOL_SHAPE_FLAG_PHYS, 0);
        match (bf, closest) {
            (Some(t_bf), Some((leaf, t))) => {
                hits += 1;
                assert!(
                    (t - t_bf).abs() < 1.0e-4,
                    "closest toi {t} != brute force {t_bf} (o={origin:?}, d={dir:?})"
                );
                let s = &scene.shapes()[leaf as usize];
                let t_leaf = gerry_sim::physics::ray_intersect_aabb_3d(
                    origin, dir, s.aabb_min, s.aabb_max, max_dist,
                )
                .expect("reported leaf must intersect");
                assert!((t_leaf - t).abs() < 1.0e-4);
            }
            (None, None) => misses += 1,
            // BVH best-first uses strict `toi < max_dist`; only an exact-boundary hit may differ.
            (Some(t_bf), None) => assert!(
                (t_bf - max_dist).abs() < 1.0e-3,
                "missed hit at {t_bf} < {max_dist} (o={origin:?}, d={dir:?})"
            ),
            (None, Some(hit)) => panic!("phantom hit {hit:?} (o={origin:?}, d={dir:?})"),
        }

        // Segment parity with identical direction/length arithmetic.
        let end = [
            origin[0] + dir[0] * max_dist,
            origin[1] + dir[1] * max_dist,
            origin[2] + dir[2] * max_dist,
        ];
        let (sd, sl) = seg_dir_and_len(origin, end);
        assert_eq!(
            scene.segment_blocked(origin, end, GCOL_SHAPE_FLAG_PHYS, 0),
            scene
                .raycast_closest(origin, sd, sl, GCOL_SHAPE_FLAG_PHYS, 0)
                .is_some()
        );
        assert_eq!(
            scene.has_line_of_sight(origin, end),
            !scene.segment_blocked(origin, end, GCOL_SHAPE_FLAG_PHYS, 0)
        );
    }
    assert!(
        hits > 200 && misses > 200,
        "fan must exercise both hits ({hits}) and misses ({misses})"
    );
}

#[test]
fn raycast_known_pillar_floor_and_inside_start_geometry() {
    let boxes = build_static_scene_boxes();
    let scene = StaticScene::from_default_boxes(&boxes);

    // Inner pillar #1 at (22, 4, 0), half = [1.1, 4.0, 1.1] -> entry face at x = 20.9.
    let (idx, toi) = scene
        .raycast_closest(
            [14.0, 2.0, 0.0],
            [1.0, 0.0, 0.0],
            20.0,
            GCOL_SHAPE_FLAG_PHYS,
            0,
        )
        .expect("pillar hit");
    assert_eq!(idx, 1);
    assert!((toi - 6.9).abs() < 1.0e-4, "toi={toi}");
    assert!(!scene.has_line_of_sight([14.0, 2.0, 0.0], [28.0, 2.0, 0.0]));
    assert!(scene.has_line_of_sight([0.0, 2.0, 5.0], [0.0, 2.0, 10.0]));
    // Short of the pillar face -> not blocked.
    assert!(!scene.segment_blocked([14.0, 2.0, 0.0], [20.5, 2.0, 0.0], GCOL_SHAPE_FLAG_PHYS, 0));

    // Straight down onto the floor (top y = 0) from y = 2 (2D builds use the point fallback).
    let (fidx, ftoi) = scene
        .raycast_closest(
            [0.0, 2.0, 5.0],
            [0.0, -1.0, 0.0],
            10.0,
            GCOL_SHAPE_FLAG_PHYS,
            0,
        )
        .expect("floor hit");
    assert_eq!(fidx, 0);
    assert!((ftoi - 2.0).abs() < 1.0e-4);
    assert!(scene.raycast_any(
        [0.0, 2.0, 5.0],
        [0.0, -1.0, 0.0],
        10.0,
        GCOL_SHAPE_FLAG_PHYS,
        0
    ));
    // Straight up into open sky -> nothing.
    assert!(scene
        .raycast_closest(
            [0.0, 2.0, 5.0],
            [0.0, 1.0, 0.0],
            50.0,
            GCOL_SHAPE_FLAG_PHYS,
            0
        )
        .is_none());

    // Ray starting inside the solid pillar reports toi = 0.
    let (iidx, itoi) = scene
        .raycast_closest(
            [22.0, 2.0, 0.0],
            [0.0, 0.0, 1.0],
            10.0,
            GCOL_SHAPE_FLAG_PHYS,
            0,
        )
        .expect("inside start");
    assert_eq!(iidx, 1);
    assert_eq!(itoi, 0.0);
}

#[test]
fn raycast_door_group_toggle_exclude_group_and_flag_filters() {
    let blob = default_valid_box_gcol();
    let mut scene = StaticScene::from_gcol(&blob).expect("valid door scene");
    let a = [0.0, 1.0, -5.0];
    let b = [0.0, 1.0, 5.0];

    // Door (group 3) spans z in [-0.5, 0.5].
    assert!(scene.segment_blocked(a, b, GCOL_SHAPE_FLAG_PHYS, 0));
    assert!(!scene.has_line_of_sight(a, b));
    let (idx, toi) = scene
        .raycast_closest(a, [0.0, 0.0, 1.0], 10.0, GCOL_SHAPE_FLAG_PHYS, 0)
        .expect("door hit");
    assert_eq!(idx, 1);
    assert!((toi - 4.5).abs() < 1.0e-4, "toi={toi}");

    // exclude_group skips the door; an unrelated group id does not.
    assert!(!scene.segment_blocked(a, b, GCOL_SHAPE_FLAG_PHYS, 3));
    assert!(!scene.raycast_any(a, [0.0, 0.0, 1.0], 10.0, GCOL_SHAPE_FLAG_PHYS, 3));
    assert!(scene.segment_blocked(a, b, GCOL_SHAPE_FLAG_PHYS, 7));

    // Flag filtering: acoustic matches, sensor-only / empty masks never block.
    assert!(scene.segment_blocked(a, b, GCOL_SHAPE_FLAG_ACOUSTIC, 0));
    assert!(!scene.segment_blocked(a, b, gerry_abi::GCOL_SHAPE_FLAG_SENSOR, 0));
    assert!(!scene.segment_blocked(a, b, 0, 0));

    // Runtime door toggle (group 3 disabled) clears line of sight; floor stays solid.
    assert!(scene.set_group_state(3, false, 0));
    assert!(!scene.segment_blocked(a, b, GCOL_SHAPE_FLAG_PHYS, 0));
    assert!(scene.has_line_of_sight(a, b));
    assert!(scene
        .raycast_closest(a, [0.0, 0.0, 1.0], 10.0, GCOL_SHAPE_FLAG_PHYS, 0)
        .is_none());
    let (fidx, ftoi) = scene
        .raycast_closest(
            [0.0, 1.0, 0.0],
            [0.0, -1.0, 0.0],
            5.0,
            GCOL_SHAPE_FLAG_PHYS,
            0,
        )
        .expect("floor");
    assert_eq!(fidx, 0);
    assert!((ftoi - 1.0).abs() < 1.0e-4);

    // Re-enable -> blocked again; `clone_reset` restores the authored initial state.
    assert!(scene.set_group_state(3, true, 255));
    assert!(scene.segment_blocked(a, b, GCOL_SHAPE_FLAG_PHYS, 0));
    assert!(scene.set_group_state(3, false, 0));
    let reset = scene.clone_reset();
    assert!(reset.segment_blocked(a, b, GCOL_SHAPE_FLAG_PHYS, 0));
}

#[test]
fn raycast_finite_and_degenerate_input_guards() {
    let boxes = build_static_scene_boxes();
    let scene = StaticScene::from_default_boxes(&boxes);
    let o = [0.0, 2.0, 5.0];
    let d = [0.0, -1.0, 0.0];
    let phys = GCOL_SHAPE_FLAG_PHYS;

    // Non-finite origin / direction.
    assert!(scene
        .raycast_closest([f32::NAN, 2.0, 5.0], d, 10.0, phys, 0)
        .is_none());
    assert!(!scene.raycast_any([f32::NAN, 2.0, 5.0], d, 10.0, phys, 0));
    assert!(!scene.raycast_any(o, [f32::INFINITY, 0.0, 0.0], 10.0, phys, 0));
    // Zero-length direction.
    assert!(scene.raycast_closest(o, [0.0; 3], 10.0, phys, 0).is_none());
    // Invalid max distances.
    for bad in [0.0, -1.0, f32::INFINITY, f32::NAN] {
        assert!(scene.raycast_closest(o, d, bad, phys, 0).is_none());
        assert!(!scene.raycast_any(o, d, bad, phys, 0));
    }

    // Segments: non-finite endpoints are conservatively blocked, degenerate ones are clear.
    assert!(scene.segment_blocked([f32::NAN, 1.0, 0.0], [0.0, 1.0, 0.0], phys, 0));
    assert!(scene.segment_blocked([0.0, 1.0, 0.0], [0.0, f32::INFINITY, 0.0], phys, 0));
    assert!(!scene.has_line_of_sight([f32::NAN, 1.0, 0.0], [0.0, 1.0, 0.0]));
    assert!(!scene.segment_blocked(o, o, phys, 0));
    assert!(!scene.segment_blocked(o, [o[0] + 1.0e-5, o[1], o[2]], phys, 0));
    // Even a coincident point inside a pillar is "not blocked" (degenerate segment).
    assert!(!scene.segment_blocked([22.0, 2.0, 0.0], [22.0, 2.0, 0.0], phys, 0));

    // Empty scene never blocks.
    let empty = StaticScene::empty();
    assert!(empty.raycast_closest(o, d, 10.0, phys, 0).is_none());
    assert!(!empty.segment_blocked(o, [0.0, -5.0, 5.0], phys, 0));
    assert!(empty.has_line_of_sight(o, [0.0, -5.0, 5.0]));
}

#[cfg(feature = "dim3")]
#[test]
fn dim3_raycast_obb_hull_and_trimesh_leaf_paths() {
    let mat = GcolMaterial {
        name_hash: 1,
        absorption_u16: 30_000,
        tau_mm: 0,
        friction_u8: 75,
        restitution_u8: 25,
        mat_flags: 0,
        surface_class: 1,
        _reserved: 0,
    };

    // OBB: half [2, 2, 0.5] rotated 90 deg about +Y -> world extents [0.5, 2, 2] at (0, 2, 0).
    let s = core::f32::consts::FRAC_1_SQRT_2;
    let blob_obb = build_gcol_blob(
        0,
        &[mat],
        &[GcolShape {
            name_hash: 1,
            kind: GCOL_SHAPE_BOX,
            material_id: 0,
            flags: GCOL_SHAPE_FLAG_PHYS | GCOL_SHAPE_FLAG_ACOUSTIC,
            box_ref: 0,
            aabb_min: [-0.5, 0.0, -2.0],
            aabb_max: [0.5, 4.0, 2.0],
            ..GcolShape::zeroed()
        }],
        &[GcolBox {
            center: [0.0, 2.0, 0.0],
            half_extents: [2.0, 2.0, 0.5],
            quat_xyzw: [0.0, s, 0.0, s],
            ..GcolBox::zeroed()
        }],
        &[],
        &[],
    );
    let sc_obb = StaticScene::from_gcol(&blob_obb).expect("obb scene");
    let (oi, ot) = sc_obb
        .raycast_closest(
            [0.0, 1.0, -5.0],
            [0.0, 0.0, 1.0],
            10.0,
            GCOL_SHAPE_FLAG_PHYS,
            0,
        )
        .expect("obb hit");
    assert_eq!(oi, 0);
    assert!((ot - 3.0).abs() < 1.0e-3, "obb toi={ot}");
    assert!(!sc_obb.has_line_of_sight([-3.0, 1.0, -1.5], [3.0, 1.0, -1.5]));
    assert!(sc_obb.has_line_of_sight([-3.0, 1.0, -2.6], [3.0, 1.0, -2.6]));

    // Closed box hull / trimesh: half [2, 3, 0.3] centered (0, 3, 0) -> +Z face at z = 0.3.
    let hx = 2.0f32;
    let hy = 3.0f32;
    let cy = 3.0f32;
    let hz = 0.3f32;
    #[rustfmt::skip]
    let verts = [
        -hx, cy - hy, -hz,  hx, cy - hy, -hz,  hx, cy + hy, -hz, -hx, cy + hy, -hz,
        -hx, cy - hy,  hz,  hx, cy - hy,  hz,  hx, cy + hy,  hz, -hx, cy + hy,  hz,
    ];
    #[rustfmt::skip]
    let tris: [u16; 36] = [
        0, 2, 1, 0, 3, 2, 4, 5, 6, 4, 6, 7, 0, 4, 7, 0, 7, 3,
        1, 2, 6, 1, 6, 5, 0, 1, 5, 0, 5, 4, 3, 7, 6, 3, 6, 2,
    ];
    for kind in [GCOL_SHAPE_HULL, GCOL_SHAPE_TRIMESH] {
        let blob = build_gcol_blob(
            0,
            &[mat],
            &[GcolShape {
                name_hash: 2,
                kind,
                material_id: 0,
                flags: GCOL_SHAPE_FLAG_PHYS | GCOL_SHAPE_FLAG_CLOSED,
                vert_first: 0,
                vert_count: 8,
                idx_first: 0,
                idx_count: 36,
                box_ref: GCOL_NO_BOX_REF,
                aabb_min: [-hx, 0.0, -hz],
                aabb_max: [hx, 6.0, hz],
                ..GcolShape::zeroed()
            }],
            &[],
            &verts,
            &tris,
        );
        let sc = StaticScene::from_gcol(&blob).expect("mesh scene");
        let (mi, mt) = sc
            .raycast_closest(
                [0.0, 2.0, 3.0],
                [0.0, 0.0, -1.0],
                10.0,
                GCOL_SHAPE_FLAG_PHYS,
                0,
            )
            .expect("mesh hit");
        assert_eq!(mi, 0);
        assert!((mt - 2.7).abs() < 1.0e-3, "kind {kind} toi={mt}");
        assert!(sc.raycast_any(
            [0.0, 2.0, 3.0],
            [0.0, 0.0, -1.0],
            10.0,
            GCOL_SHAPE_FLAG_PHYS,
            0
        ));
        assert!(!sc.has_line_of_sight([0.0, 2.0, 3.0], [0.0, 2.0, -3.0]));
        assert!(sc.has_line_of_sight([0.0, 7.0, 3.0], [0.0, 7.0, -3.0]));
    }
}

#[cfg(all(feature = "dim2", not(feature = "dim3")))]
#[test]
fn dim2_xy_raycasts_exact_geometry_and_vertical_fallback() {
    let mat = GcolMaterial {
        name_hash: 1,
        absorption_u16: 52_428,
        tau_mm: 0,
        friction_u8: 60,
        restitution_u8: 30,
        mat_flags: 0,
        surface_class: 2,
        _reserved: 0,
    };
    let verts = [
        -1.0f32, -1.0, 1.0, -1.0, 1.0, 1.0, -1.0, 1.0, // Convex box poly
        -5.0, -2.0, 5.0, -2.0, // Floor polyline
    ];
    let idx = [0u16, 1];
    let s_poly = GcolShape {
        name_hash: 1,
        kind: GCOL_SHAPE_CONVEX_POLY2D,
        material_id: 0,
        flags: GCOL_SHAPE_FLAG_PHYS | GCOL_SHAPE_FLAG_CLOSED,
        vert_first: 0,
        vert_count: 4,
        idx_first: 0,
        idx_count: 0,
        box_ref: GCOL_NO_BOX_REF,
        aabb_min: [-1.0, -1.0, 0.0],
        aabb_max: [1.0, 1.0, 0.0],
        ..GcolShape::zeroed()
    };
    let s_line = GcolShape {
        name_hash: 2,
        kind: GCOL_SHAPE_POLYLINE2D,
        material_id: 0,
        flags: GCOL_SHAPE_FLAG_PHYS,
        vert_first: 4,
        vert_count: 2,
        idx_first: 0,
        idx_count: 2,
        box_ref: GCOL_NO_BOX_REF,
        aabb_min: [-5.0, -2.0, 0.0],
        aabb_max: [5.0, -2.0, 0.0],
        ..GcolShape::zeroed()
    };
    let blob = build_gcol_blob(GCOL_FLAG_DIM2, &[mat], &[s_poly, s_line], &[], &verts, &idx);
    let scene = StaticScene::from_gcol(&blob).expect("dim2 gcol");
    assert!(scene.is_dim2_scene());
    let phys = GCOL_SHAPE_FLAG_PHYS;

    let (pi, pt) = scene
        .raycast_closest([-4.0, 0.0, 0.0], [1.0, 0.0, 0.0], 10.0, phys, 0)
        .expect("poly hit");
    assert_eq!(pi, 0);
    assert!((pt - 3.0).abs() < 1.0e-4, "poly toi={pt}");

    let (li, lt) = scene
        .raycast_closest([3.0, 0.0, 0.0], [0.0, -1.0, 0.0], 5.0, phys, 0)
        .expect("polyline hit");
    assert_eq!(li, 1);
    assert!((lt - 2.0).abs() < 1.0e-4, "polyline toi={lt}");

    // Pure +Z ray (no XY motion): containment fallback.
    assert_eq!(
        scene.raycast_closest([0.0, 0.0, 0.0], [0.0, 0.0, 1.0], 5.0, phys, 0),
        Some((0, 0.0))
    );
    assert!(scene.raycast_any([0.0, 0.0, 0.0], [0.0, 0.0, 1.0], 5.0, phys, 0));
    assert!(scene
        .raycast_closest([3.0, 0.0, 0.0], [0.0, 0.0, 1.0], 5.0, phys, 0)
        .is_none());

    assert!(scene.segment_blocked([-4.0, 0.0, 0.0], [4.0, 0.0, 0.0], phys, 0));
    assert!(!scene.segment_blocked([-4.0, 3.0, 0.0], [4.0, 3.0, 0.0], phys, 0));
}
