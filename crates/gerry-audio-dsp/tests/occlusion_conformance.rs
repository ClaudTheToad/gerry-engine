//! Reference 5-ray acoustic occlusion conformance generator and test suite.
//!
//! Computes deterministic reference obstruction, occlusion, and reverb-send values across both
//! `engine-v1` (material absorption) and `engine-v2-thickness` (`exit_toi` Beer-Lambert slab
//! weighting) for cross-validation with TypeScript `packages/audio`.

const ACOUSTIC_APERTURE_RADIUS_M: f32 = 1.45;
const FLOOR_CLEARANCE_Y: f32 = 0.15;
const DEFAULT_THICKNESS_HALF_TAU_M: f32 = 0.40;

#[derive(Clone, Copy, Debug)]
struct OccluderBox {
    id: u32,
    min: [f32; 3],
    max: [f32; 3],
    absorption: f32,
    enclosure_wall: bool,
}

#[derive(Clone, Copy, Debug)]
struct RayHit {
    id: u32,
    toi: f32,
    exit_toi: f32,
    absorption: f32,
    enclosure_wall: bool,
}

#[derive(Clone, Copy, Debug, PartialEq)]
struct AcousticResult {
    obstruction: f32,
    occlusion: f32,
    reverb_send: f32,
    rays_cast: u32,
    center_hit: bool,
    lateral_hits: u32,
    enclosure_wall_hits: u32,
}

#[inline]
fn sub3(a: [f32; 3], b: [f32; 3]) -> [f32; 3] {
    [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
}

#[inline]
fn add3(a: [f32; 3], b: [f32; 3]) -> [f32; 3] {
    [a[0] + b[0], a[1] + b[1], a[2] + b[2]]
}

#[inline]
fn mul3(a: [f32; 3], s: f32) -> [f32; 3] {
    [a[0] * s, a[1] * s, a[2] * s]
}

#[inline]
fn dot3(a: [f32; 3], b: [f32; 3]) -> f32 {
    a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}

#[inline]
fn cross3(a: [f32; 3], b: [f32; 3]) -> [f32; 3] {
    [
        a[1] * b[2] - a[2] * b[1],
        a[2] * b[0] - a[0] * b[2],
        a[0] * b[1] - a[1] * b[0],
    ]
}

#[inline]
fn len3(v: [f32; 3]) -> f32 {
    dot3(v, v).sqrt()
}

#[inline]
fn normalize_or_zero(v: [f32; 3]) -> [f32; 3] {
    let l = len3(v);
    if l > 1e-6 {
        mul3(v, 1.0 / l)
    } else {
        [0.0, 0.0, 0.0]
    }
}

fn ray_intersect_aabb(
    orig: [f32; 3],
    dir: [f32; 3],
    max_dist: f32,
    b: &OccluderBox,
) -> Option<(f32, f32)> {
    let mut t_min = f32::NEG_INFINITY;
    let mut t_max = f32::INFINITY;
    for i in 0..3 {
        if dir[i].abs() < 1e-8 {
            if orig[i] < b.min[i] || orig[i] > b.max[i] {
                return None;
            }
        } else {
            let inv = 1.0 / dir[i];
            let mut t0 = (b.min[i] - orig[i]) * inv;
            let mut t1 = (b.max[i] - orig[i]) * inv;
            if t0 > t1 {
                core::mem::swap(&mut t0, &mut t1);
            }
            t_min = t_min.max(t0);
            t_max = t_max.min(t1);
            if t_min > t_max {
                return None;
            }
        }
    }
    if t_max < 0.0 || t_min > max_dist {
        return None;
    }
    let toi = t_min.max(0.0);
    let exit_toi = t_max.min(max_dist);
    Some((toi, exit_toi))
}

fn cast_ray(boxes: &[OccluderBox], orig: [f32; 3], dir: [f32; 3], max_dist: f32) -> Option<RayHit> {
    let mut best: Option<RayHit> = None;
    for b in boxes {
        if let Some((toi, exit_toi)) = ray_intersect_aabb(orig, dir, max_dist, b) {
            if best.is_none_or(|cur| toi < cur.toi) {
                best = Some(RayHit {
                    id: b.id,
                    toi,
                    exit_toi,
                    absorption: b.absorption,
                    enclosure_wall: b.enclosure_wall,
                });
            }
        }
    }
    best
}

fn effective_absorption(hit: RayHit, use_thickness: bool) -> f32 {
    let a = hit.absorption.clamp(0.0, 1.0);
    if !use_thickness || hit.exit_toi <= hit.toi {
        return a;
    }
    let thickness = hit.exit_toi - hit.toi;
    let t2 = thickness * thickness;
    let tau2 = DEFAULT_THICKNESS_HALF_TAU_M * DEFAULT_THICKNESS_HALF_TAU_M;
    let weight = t2 / (t2 + tau2);
    (a + (1.0 - a) * weight).clamp(0.0, 1.0)
}

fn probe_5ray_cross_aperture(
    boxes: &[OccluderBox],
    listener: [f32; 3],
    emitter: [f32; 3],
    aperture_radius: f32,
    use_thickness: bool,
) -> AcousticResult {
    let delta = sub3(emitter, listener);
    let dist = len3(delta);
    if !dist.is_finite() || dist <= 0.35 {
        return AcousticResult {
            obstruction: 0.0,
            occlusion: 0.0,
            reverb_send: 0.38,
            rays_cast: 0,
            center_hit: false,
            lateral_hits: 0,
            enclosure_wall_hits: 0,
        };
    }

    let dir = mul3(delta, 1.0 / dist);
    let ray_len = (dist - 0.24).max(0.05);
    let start_center = add3(listener, mul3(dir, 0.12));

    let ref_up = if dir[1].abs() < 0.92 {
        [0.0, 1.0, 0.0]
    } else {
        [1.0, 0.0, 0.0]
    };
    let right = mul3(normalize_or_zero(cross3(dir, ref_up)), aperture_radius);
    let up = mul3(normalize_or_zero(cross3(right, dir)), aperture_radius);

    let center_hit = cast_ray(boxes, start_center, dir, ray_len);
    let center_not_embedded = center_hit.is_none_or(|h| h.toi > 1e-4);

    let mut lateral_hits = 0u32;
    let mut enclosure_wall_hits = 0u32;
    let mut max_abs = 0.0f32;
    let mut rays_cast = 1u32;

    if let Some(h) = center_hit {
        max_abs = max_abs.max(effective_absorption(h, use_thickness));
        if h.enclosure_wall {
            enclosure_wall_hits += 1;
        }
    }

    let offsets = [right, mul3(right, -1.0), up, mul3(up, -1.0)];
    for off in offsets {
        let raw_l = add3(add3(listener, off), mul3(dir, 0.12));
        let raw_e = add3(emitter, off);

        let hit = if raw_l[1] < FLOOR_CLEARANCE_Y || raw_e[1] < FLOOR_CLEARANCE_Y {
            let cl_l = [raw_l[0], raw_l[1].max(FLOOR_CLEARANCE_Y), raw_l[2]];
            let cl_e = [raw_e[0], raw_e[1].max(FLOOR_CLEARANCE_Y), raw_e[2]];
            let seg = sub3(cl_e, cl_l);
            let slen = len3(seg);
            if slen <= 0.17 {
                continue;
            }
            rays_cast += 1;
            cast_ray(boxes, cl_l, mul3(seg, 1.0 / slen), (slen - 0.12).max(0.05))
        } else {
            rays_cast += 1;
            cast_ray(boxes, raw_l, dir, ray_len)
        };

        if let Some(h) = hit {
            let self_clip =
                center_not_embedded && h.toi <= 1e-4 && center_hit.is_none_or(|ch| ch.id != h.id);
            if self_clip {
                continue;
            }
            lateral_hits += 1;
            max_abs = max_abs.max(effective_absorption(h, use_thickness));
            if h.enclosure_wall {
                enclosure_wall_hits += 1;
            }
        }
    }

    let has_center = center_hit.is_some();
    let lat_ratio = (lateral_hits as f32) * 0.25;
    let wall_ratio = (enclosure_wall_hits as f32) * 0.20;

    let (obstruction, occlusion) = if has_center && enclosure_wall_hits > 0 {
        let occ =
            (max_abs * (0.20 + 0.80 * lat_ratio) * (0.35 + 0.65 * wall_ratio)).clamp(0.0, 0.98);
        let obs = ((0.68 + 0.30 * lat_ratio) * max_abs.max(0.85)).clamp(occ, 1.0);
        (obs, occ)
    } else if has_center {
        let obs = ((0.65 + 0.28 * lat_ratio) * max_abs.max(0.85)).clamp(0.0, 1.0);
        let occ = (0.20 * lat_ratio).clamp(0.0, 0.20);
        (obs, occ)
    } else {
        (0.22 * lat_ratio, 0.04 * lat_ratio)
    };

    let reverb_send = (0.38 * (1.0 - 0.78 * occlusion)).clamp(0.04, 0.65);

    AcousticResult {
        obstruction,
        occlusion,
        reverb_send,
        rays_cast,
        center_hit: has_center,
        lateral_hits,
        enclosure_wall_hits,
    }
}

struct VectorCase {
    name: &'static str,
    model: &'static str,
    use_thickness: bool,
    listener: [f32; 3],
    emitter: [f32; 3],
    boxes: Vec<OccluderBox>,
}

fn build_conformance_cases() -> Vec<VectorCase> {
    let pillar = OccluderBox {
        id: 1,
        min: [-0.6, 0.0, -0.6],
        max: [0.6, 4.0, 0.6],
        absorption: 0.92,
        enclosure_wall: false,
    };
    let wide_wall = OccluderBox {
        id: 2,
        min: [-8.0, 0.0, -0.5],
        max: [8.0, 4.5, 0.5],
        absorption: 0.95,
        enclosure_wall: true,
    };
    let doorway_left = OccluderBox {
        id: 3,
        min: [-8.0, 0.0, -0.4],
        max: [-0.9, 4.0, 0.4],
        absorption: 0.95,
        enclosure_wall: true,
    };
    let doorway_right = OccluderBox {
        id: 4,
        min: [0.9, 0.0, -0.4],
        max: [8.0, 4.0, 0.4],
        absorption: 0.95,
        enclosure_wall: true,
    };
    let thin_pane = OccluderBox {
        id: 5,
        min: [-6.0, 0.0, -0.05],
        max: [6.0, 4.0, 0.05],
        absorption: 0.45,
        enclosure_wall: true,
    };
    let thick_bunker = OccluderBox {
        id: 6,
        min: [-6.0, 0.0, -1.0],
        max: [6.0, 4.0, 1.0],
        absorption: 0.45,
        enclosure_wall: true,
    };
    let side_wall = OccluderBox {
        id: 7,
        min: [0.0, 0.0, -6.0],
        max: [0.6, 4.0, 6.0],
        absorption: 0.90,
        enclosure_wall: true,
    };

    vec![
        VectorCase {
            name: "co_located_bypass",
            model: "engine-v1",
            use_thickness: false,
            listener: [0.0, 1.6, 0.0],
            emitter: [0.1, 1.6, -0.15],
            boxes: vec![wide_wall],
        },
        VectorCase {
            name: "open_unobstructed",
            model: "engine-v1",
            use_thickness: false,
            listener: [-3.0, 1.7, 4.0],
            emitter: [3.0, 1.7, 4.0],
            boxes: vec![pillar],
        },
        VectorCase {
            name: "pillar_diffraction",
            model: "engine-v1",
            use_thickness: false,
            listener: [0.0, 1.7, 3.0],
            emitter: [0.0, 1.7, -3.0],
            boxes: vec![pillar],
        },
        VectorCase {
            name: "full_chamber_wall",
            model: "engine-v1",
            use_thickness: false,
            listener: [0.0, 1.7, 4.0],
            emitter: [0.0, 1.7, -4.0],
            boxes: vec![wide_wall],
        },
        VectorCase {
            name: "doorway_partial_bleed",
            model: "engine-v1",
            use_thickness: false,
            listener: [0.0, 1.7, 3.5],
            emitter: [0.0, 1.7, -3.5],
            boxes: vec![doorway_left, doorway_right],
        },
        VectorCase {
            name: "crouch_floor_clamp",
            model: "engine-v1",
            use_thickness: false,
            listener: [0.0, 0.55, 3.0],
            emitter: [0.0, 0.55, -3.0],
            boxes: vec![wide_wall],
        },
        VectorCase {
            name: "wall_embedded_emitter",
            model: "engine-v1",
            use_thickness: false,
            listener: [0.0, 1.7, 3.0],
            emitter: [0.0, 1.7, 0.0],
            boxes: vec![wide_wall],
        },
        VectorCase {
            name: "oblique_wall_hug_self_clip_guard",
            model: "engine-v1",
            use_thickness: false,
            listener: [-0.35, 1.7, 4.0],
            emitter: [-2.0, 1.7, -4.0],
            boxes: vec![side_wall, pillar],
        },
        VectorCase {
            name: "thin_wall_v2_thickness",
            model: "engine-v2-thickness",
            use_thickness: true,
            listener: [0.0, 1.7, 3.0],
            emitter: [0.0, 1.7, -3.0],
            boxes: vec![thin_pane],
        },
        VectorCase {
            name: "thick_bunker_v2_thickness",
            model: "engine-v2-thickness",
            use_thickness: true,
            listener: [0.0, 1.7, 3.0],
            emitter: [0.0, 1.7, -3.0],
            boxes: vec![thick_bunker],
        },
    ]
}

fn format_vec3(v: [f32; 3]) -> String {
    format!("[{:.6}, {:.6}, {:.6}]", v[0], v[1], v[2])
}

fn generate_fixtures_json() -> String {
    let cases = build_conformance_cases();
    let mut out = String::from("{\n  \"apertureRadius\": 1.45,\n  \"floorClearanceY\": 0.15,\n  \"thicknessHalfTauM\": 0.4,\n  \"cases\": [\n");
    for (ci, c) in cases.iter().enumerate() {
        let res = probe_5ray_cross_aperture(
            &c.boxes,
            c.listener,
            c.emitter,
            ACOUSTIC_APERTURE_RADIUS_M,
            c.use_thickness,
        );
        out.push_str("    {\n");
        out.push_str(&format!("      \"name\": \"{}\",\n", c.name));
        out.push_str(&format!("      \"model\": \"{}\",\n", c.model));
        out.push_str(&format!(
            "      \"listener\": {},\n",
            format_vec3(c.listener)
        ));
        out.push_str(&format!("      \"emitter\": {},\n", format_vec3(c.emitter)));
        out.push_str("      \"boxes\": [\n");
        for (bi, b) in c.boxes.iter().enumerate() {
            out.push_str(&format!(
                "        {{ \"id\": {}, \"min\": {}, \"max\": {}, \"absorption\": {:.6}, \"enclosureWall\": {} }}",
                b.id,
                format_vec3(b.min),
                format_vec3(b.max),
                b.absorption,
                b.enclosure_wall
            ));
            if bi + 1 < c.boxes.len() {
                out.push(',');
            }
            out.push('\n');
        }
        out.push_str("      ],\n");
        out.push_str(&format!(
            "      \"expected\": {{ \"obstruction\": {:.8}, \"occlusion\": {:.8}, \"reverbSend\": {:.8}, \"raysCast\": {}, \"centerHit\": {}, \"lateralHits\": {}, \"enclosureWallHits\": {} }}\n",
            res.obstruction,
            res.occlusion,
            res.reverb_send,
            res.rays_cast,
            res.center_hit,
            res.lateral_hits,
            res.enclosure_wall_hits
        ));
        out.push_str("    }");
        if ci + 1 < cases.len() {
            out.push(',');
        }
        out.push('\n');
    }
    out.push_str("  ]\n}\n");
    out
}

#[test]
fn five_ray_occlusion_physics_laws_hold_across_cases() {
    let cases = build_conformance_cases();
    let results: Vec<(&str, AcousticResult)> = cases
        .iter()
        .map(|c| {
            (
                c.name,
                probe_5ray_cross_aperture(
                    &c.boxes,
                    c.listener,
                    c.emitter,
                    ACOUSTIC_APERTURE_RADIUS_M,
                    c.use_thickness,
                ),
            )
        })
        .collect();

    let by_name = |n: &str| results.iter().find(|r| r.0 == n).unwrap().1;
    assert_eq!(by_name("co_located_bypass").rays_cast, 0);
    assert_eq!(by_name("open_unobstructed").occlusion, 0.0);
    assert!(by_name("pillar_diffraction").obstruction > 0.5);
    assert!(by_name("pillar_diffraction").occlusion <= 0.20);
    assert!(by_name("full_chamber_wall").occlusion > 0.85);
    assert!(by_name("doorway_partial_bleed").occlusion < 0.10);
    assert!(by_name("doorway_partial_bleed").obstruction > 0.0);
    assert!(
        by_name("thick_bunker_v2_thickness").occlusion
            > by_name("thin_wall_v2_thickness").occlusion
    );
}

#[test]
fn occlusion_conformance_fixture_matches_generated_vectors() {
    let generated = generate_fixtures_json();
    let fixture_path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("fixtures")
        .join("occlusion-vectors.json");

    if std::env::var("UPDATE_OCCLUSION_VECTORS").as_deref() == Ok("1") {
        if let Some(parent) = fixture_path.parent() {
            std::fs::create_dir_all(parent).unwrap();
        }
        std::fs::write(&fixture_path, &generated).unwrap();
    }

    let existing = std::fs::read_to_string(&fixture_path)
        .unwrap_or_else(|e| panic!("Failed to read {}: {e}", fixture_path.display()));
    assert_eq!(
        existing.replace("\r\n", "\n"),
        generated.replace("\r\n", "\n"),
        "occlusion-vectors.json is stale; re-run with UPDATE_OCCLUSION_VECTORS=1"
    );
}
