//! Vertical Slice `"THE VAULT DOOR"` Level Architecture & Door/Wall Geometry.
//!
//! Layout overview (XZ plane, meters, floor `y = 0`):
//! - Tutorial Hall A: `x in [-16.0, 0.0]`, `z in [24.0, 40.0]`, `h = 4.5m` (spawn `[-8.0, 1.6, 36.0]`)
//! - Corridor B: `x in [-4.0, 2.0]`, `z in [-5.5, 24.0]`, `h = 3.6m` (25m+ approach + north slit alcove)
//! - Shared 1.2m Acoustic Wall (`x in [2.0, 3.2]`):
//!   * `0.2m` reveal slit at `z in [8.9, 9.1]`, `y in [0.0, 2.2]`
//!   * `3.0m x 3.4m` Door D (`group_id = 1`, `STATIC_MAT_DOOR`) at `(2.6, 1.7, -3.0)` (`z in [-4.5, -1.5]`)
//! - Arena C: `28m x 36m x 8.0m` (`x in [3.2, 31.2]`, `z in [-22.0, 14.0]`) w/ 4 pillars + Boss Dais.

use crate::static_scene::StaticScene;
use gerry_abi::{
    StaticBoxColliderDesc, GCOL_SHAPE_FLAG_TOGGLEABLE, STATIC_MAT_COVER, STATIC_MAT_DOOR,
    STATIC_MAT_FLOOR, STATIC_MAT_HALL, STATIC_MAT_OCCLUSION_WALL, STATIC_MAT_PILLAR,
};

pub const SLICE_DOOR_GROUP_ID: u16 = 1;
pub const SLICE_DOOR_SLIDE_TICKS: u32 = 50;
pub const SLICE_DOOR_CENTER: [f32; 3] = [2.6, 1.7, -3.0];
pub const SLICE_DOOR_HALF: [f32; 3] = [0.6, 1.7, 1.5];
pub const SLICE_DOOR_MIN: [f32; 3] = [2.0, 0.0, -4.5];
pub const SLICE_DOOR_MAX: [f32; 3] = [3.2, 3.4, -1.5];

pub const SLICE_PLAYER_SPAWN: [f32; 3] = [-8.0, 1.6, 36.0];
pub const SLICE_BOSS_DAIS_POS: [f32; 3] = [20.0, 0.7, -3.0];
pub const SLICE_ARENA_BOUNDS: [f32; 4] = [-16.5, 31.5, -22.5, 40.5];

/// Pre-rasterized solid grid bounds covering Hall A, Corridor B, and Arena C at `0.5 m` cell resolution.
pub const SLICE_SOLID_ORIGIN: [f32; 2] = [-18.0, -24.0];
pub const SLICE_SOLID_CELL_M: f32 = 0.5;
pub const SLICE_SOLID_W: u16 = 104; // 52m (-18..34)
pub const SLICE_SOLID_H: u16 = 132; // 66m (-24..42)
pub const SLICE_SOLID_LEN: usize = (SLICE_SOLID_W as usize) * (SLICE_SOLID_H as usize);

/// Acoustic emitter reveal positions inside Arena C facing Door D (`+-37 deg` cone from Corridor B).
pub const SLICE_REVEAL_EMITTER_POS: [[f32; 3]; 4] = [
    [20.0, 1.6, -3.0], // Dais Warden drone
    [21.0, 1.6, -0.5], // NE Turret beacon
    [21.0, 1.6, -5.5], // SE Turret beacon
    [14.0, 1.6, -3.0], // Arena Center Husk pack
];

/// Pillar descriptors (`center_x, center_z, half_x, half_z`).
pub const SLICE_PILLARS: [[f32; 4]; 4] = [
    [11.0, 4.5, 1.25, 1.25],
    [11.0, -10.5, 1.25, 1.25],
    [24.0, 4.5, 1.25, 1.25],
    [24.0, -10.5, 1.25, 1.25],
];

/// Builds the unified `StaticScene` for `"THE VAULT DOOR"` (`24` boxes, `group_id = 1` toggleable door).
pub fn build_slice_static_scene() -> StaticScene {
    let mut boxes: Vec<(StaticBoxColliderDesc, u16, u16)> = Vec::with_capacity(24);
    let mut push_box =
        |center: [f32; 3], half: [f32; 3], mat: f32, abs: f32, flags: u16, gid: u16| {
            boxes.push((
                StaticBoxColliderDesc {
                    center,
                    half_extents: half,
                    meta: [mat, abs],
                },
                flags,
                gid,
            ));
        };

    // 1. Continuous Ground Floor Slab (`x in [-20..36], z in [-26..44], y in [-1..0]`)
    push_box(
        [8.0, -0.5, 9.0],
        [28.0, 0.5, 35.0],
        STATIC_MAT_FLOOR,
        0.45,
        0,
        0,
    );

    // 2. Tutorial Hall A (`x in [-16..0], z in [24..40], h=4.5`)
    push_box(
        [-8.0, 2.25, 40.5],
        [8.5, 2.25, 0.5],
        STATIC_MAT_HALL,
        0.65,
        0,
        0,
    ); // South back wall (z=40)
    push_box(
        [-16.5, 2.25, 32.0],
        [0.5, 2.25, 8.5],
        STATIC_MAT_HALL,
        0.65,
        0,
        0,
    ); // West wall
    push_box(
        [0.5, 2.25, 32.0],
        [0.5, 2.25, 8.5],
        STATIC_MAT_HALL,
        0.65,
        0,
        0,
    ); // East wall
    push_box(
        [-10.25, 2.25, 23.5],
        [6.25, 2.25, 0.5],
        STATIC_MAT_HALL,
        0.65,
        0,
        0,
    ); // North lip leaving x in [-4..0] open to Corridor B
    push_box(
        [-8.0, 4.75, 32.0],
        [8.5, 0.25, 8.5],
        STATIC_MAT_HALL,
        0.55,
        0,
        0,
    ); // Hall A ceiling

    // 3. Corridor B Spine (`x in [-4..2], z in [-5.5..24], h=3.6`)
    push_box(
        [-4.5, 1.8, 9.25],
        [0.5, 1.8, 14.75],
        STATIC_MAT_HALL,
        0.70,
        0,
        0,
    ); // Corridor West wall
    push_box(
        [1.0, 1.8, 19.0],
        [1.0, 1.8, 5.0],
        STATIC_MAT_HALL,
        0.70,
        0,
        0,
    ); // East pinch wall north of alcove (`z in [14..24]`)
    push_box(
        [-1.0, 1.8, -6.0],
        [3.5, 1.8, 0.5],
        STATIC_MAT_HALL,
        0.70,
        0,
        0,
    ); // Corridor South cap
    push_box(
        [-1.0, 3.85, 9.25],
        [3.5, 0.25, 14.75],
        STATIC_MAT_HALL,
        0.55,
        0,
        0,
    ); // Corridor B ceiling

    // 4. Shared 1.2m Thick Acoustic Wall (`x in [2.0, 3.2]`) separating Corridor B from Arena C
    // 4a. North panel above slit (`z in [9.1..14.0]`)
    push_box(
        [2.6, 4.0, 11.55],
        [0.6, 4.0, 2.45],
        STATIC_MAT_OCCLUSION_WALL,
        0.94,
        0,
        0,
    );
    // 4b. Header above the 0.2m vertical slit (`z in [8.9..9.1]`, `y in [2.2..8.0]`)
    push_box(
        [2.6, 5.1, 9.0],
        [0.6, 2.9, 0.1],
        STATIC_MAT_OCCLUSION_WALL,
        0.94,
        0,
        0,
    );
    // 4c. Middle thick wall panel between slit and doorway (`z in [-1.5..8.9]`)
    push_box(
        [2.6, 4.0, 3.7],
        [0.6, 4.0, 5.2],
        STATIC_MAT_OCCLUSION_WALL,
        0.94,
        0,
        0,
    );
    // 4d. Lintel above Door D (`z in [-4.5..-1.5]`, `y in [3.4..8.0]`)
    push_box(
        [2.6, 5.7, -3.0],
        [0.6, 2.3, 1.5],
        STATIC_MAT_OCCLUSION_WALL,
        0.94,
        0,
        0,
    );
    // 4e. Door D itself (`3.0m wide x 3.4m tall x 1.2m thick`, toggleable group_id = 1!)
    push_box(
        SLICE_DOOR_CENTER,
        SLICE_DOOR_HALF,
        STATIC_MAT_DOOR,
        0.95,
        GCOL_SHAPE_FLAG_TOGGLEABLE,
        SLICE_DOOR_GROUP_ID,
    );
    // 4f. South wall panel below Door D (`z in [-22.0..-4.5]`)
    push_box(
        [2.6, 4.0, -13.25],
        [0.6, 4.0, 8.75],
        STATIC_MAT_OCCLUSION_WALL,
        0.94,
        0,
        0,
    );

    // 5. Arena C Perimeter (`x in [3.2..31.2]`, `z in [-22.0..14.0]`, `h=8.0`)
    push_box(
        [31.7, 4.0, -4.0],
        [0.5, 4.0, 18.5],
        STATIC_MAT_OCCLUSION_WALL,
        0.85,
        0,
        0,
    ); // East wall
    push_box(
        [17.2, 4.0, 14.5],
        [14.5, 4.0, 0.5],
        STATIC_MAT_OCCLUSION_WALL,
        0.85,
        0,
        0,
    ); // North wall
    push_box(
        [17.2, 4.0, -22.5],
        [14.5, 4.0, 0.5],
        STATIC_MAT_OCCLUSION_WALL,
        0.85,
        0,
        0,
    ); // South wall

    // 6. Arena C 4 Cover Pillars + Central Boss Dais
    for p in SLICE_PILLARS {
        push_box(
            [p[0], 2.0, p[1]],
            [p[2], 2.0, p[3]],
            STATIC_MAT_PILLAR,
            0.72,
            0,
            0,
        );
    }
    push_box(
        [SLICE_BOSS_DAIS_POS[0], 0.35, SLICE_BOSS_DAIS_POS[2]],
        [3.5, 0.35, 3.5],
        STATIC_MAT_COVER,
        0.50,
        0,
        0,
    );

    StaticScene::from_boxes_configured(&boxes)
}
