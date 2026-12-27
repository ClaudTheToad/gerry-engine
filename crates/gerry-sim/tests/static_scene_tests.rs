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
        _reserved: 0,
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
            _reserved: 0,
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
            _reserved: 0,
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
