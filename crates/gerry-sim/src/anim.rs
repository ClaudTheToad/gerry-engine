//! GPU Vertex Animation Texture (VAT) Crowd State & Hero Skinning (`AnimWorld`).
//!
//! Heap-allocated on demand (`Option<Box<AnimWorld>>` on `WorldSimulation`) so legacy Stress,
//! Empty, and Vertical Slice modes pay `0 B` `.bss` and `0 B` heap, preserving the fixed
//! `32 MiB` Wasm linear memory ceiling.

use crate::aosoa::{AoSoAWorld, WORLD_MAX_ENTITIES};
use crate::hibitset::HiBitSet64;
use crate::nav::NavWorld;
use crate::physics::det_cos_sin;
use gerry_abi::{
    CohortArchetype, GameEvent, GameEventBuffer, RenderAnimHeader, RenderAnimRecord,
    RenderHeroTable, WorldConfig, GAME_EVENT_CAPACITY, GAME_EVENT_MAGIC, GERRY_ABI_VERSION,
    NAV_MAX_CELLS, RENDER_ANIM_MAGIC, RENDER_ANIM_MAX_INSTANCES, RENDER_HERO_MAX_COUNT,
    RENDER_HERO_TABLE_MAGIC, WORLD_FLAG_NAV_ENABLED,
};

/// Maximum `4`-wide animation chunks (`10,240 * 4 = 40,960` crowd entities).
pub const ANIM_MAX_CHUNKS4: usize = 10_240;
/// Maximum simultaneously tracked VAT animated entities (`40,960`).
pub const ANIM_MAX_ENTITIES: usize = ANIM_MAX_CHUNKS4 * 4;
/// Maximum Horde crowd entities spawned in `?mode=horde` (`mode = 3`).
pub const HORDE_MAX_CROWD: u32 = 40_000;

/// Base render cohort buckets for Horde LOD crowd (Variant 0 -> `8,9,10`; Variant 1 -> `11,12,13`).
pub const HORDE_BUCKET_VAR0_BASE: u8 = 8;
pub const HORDE_BUCKET_VAR1_BASE: u8 = 11;
pub const HORDE_ANIM_COHORT_FIRST: u32 = 8;
pub const HORDE_ANIM_COHORT_COUNT: u32 = 6;

/// Maximum normalized phase `1.0 - 2^-15` guaranteeing `floor(clip_id + phase) == clip_id`
/// in IEEE-754 `f32` even at `clip_id = 255`.
pub const VAT_MAX_PHASE_F32: f32 = 32767.0 / 32768.0;

/// Canonical non-zero FNV-1a-32 clip-table hash placeholder when no custom hash was supplied.
pub const DEFAULT_VAT_CLIP_TABLE_HASH: u32 = 0x811C_9DC5;

/// `AnimChunk4::flags` bits.
pub const ANIM_FLAG_LOOP: u8 = 1 << 0;
pub const ANIM_FLAG_FINISHED: u8 = 1 << 1;
pub const ANIM_FLAG_HERO: u8 = 1 << 2;
pub const ANIM_FLAG_PLAYING: u8 = 1 << 3;
pub const ANIM_FLAG_EMIT_EVENTS: u8 = 1 << 4;
/// Command flag (`0x20`) for `GAME_OP_SET_ANIM_CLIP` updating `fx` without resetting clip/phase.
pub const ANIM_FLAG_FX_ONLY: u8 = 1 << 5;

/// Default camera-distance LOD squared thresholds (`18m`, `48m`).
pub const DEFAULT_LOD_DIST_SQ: [f32; 2] = [18.0 * 18.0, 48.0 * 48.0];

/// Exact 128-byte cache-line-aligned 4-wide animation state chunk (`10,240 * 128 B = 1.25 MiB`).
#[repr(C, align(64))]
#[derive(Copy, Clone, Debug)]
pub struct AnimChunk4 {
    pub phase_prev: [f32; 4],
    pub phase_curr: [f32; 4],
    pub rate: [f32; 4],
    pub blend: [f32; 4],
    pub variation: [f32; 4],
    pub fx: [f32; 4],
    pub clip_a: [u8; 4],
    pub clip_b: [u8; 4],
    pub flags: [u8; 4],
    pub archetype_id: [u8; 4],
    pub marker_latched: [u8; 4],
    pub _pad: [u32; 3],
}

const _: () = assert!(core::mem::size_of::<AnimChunk4>() == 128);
const _: () = assert!(core::mem::align_of::<AnimChunk4>() == 64);

impl AnimChunk4 {
    #[inline]
    pub const fn zeroed() -> Self {
        Self {
            phase_prev: [0.0; 4],
            phase_curr: [0.0; 4],
            rate: [0.0; 4],
            blend: [0.0; 4],
            variation: [0.0; 4],
            fx: [0.0; 4],
            clip_a: [0; 4],
            clip_b: [0; 4],
            flags: [0; 4],
            archetype_id: [0; 4],
            marker_latched: [0; 4],
            _pad: [0; 3],
        }
    }
}

/// Pushes a [`GameEvent`] safely into [`GameEventBuffer`], respecting capacity & overflow count.
#[inline]
pub fn push_game_event(buf: &mut GameEventBuffer, evt: GameEvent) {
    if buf.header.magic != GAME_EVENT_MAGIC {
        buf.header.magic = GAME_EVENT_MAGIC;
        buf.header.abi_version = GERRY_ABI_VERSION;
        buf.header.capacity = GAME_EVENT_CAPACITY as u32;
    }
    let cap = (buf.header.capacity as usize).min(GAME_EVENT_CAPACITY);
    let idx = buf.header.count as usize;
    if idx < cap {
        buf.slots[idx] = evt;
        buf.header.count = (idx + 1) as u32;
    } else {
        buf.header.dropped = buf.header.dropped.saturating_add(1);
    }
}

/// Optional-buffer wrapper for [`push_game_event`] avoiding temporary dummy stack buffers.
#[inline]
pub fn push_game_event_opt(buf: Option<&mut GameEventBuffer>, evt: GameEvent) {
    if let Some(b) = buf {
        push_game_event(b, evt);
    }
}

/// Encodes `(clip_id, phase)` into a single IEEE-754 `f32` where `floor(val) == clip_id.min(255)`
/// even when `clip_id == 255`.
#[inline(always)]
pub fn encode_clip_phase(clip_id: u8, phase: f32) -> f32 {
    let clamped_clip = (clip_id as u32).min(255) as f32;
    let clamped_phase = if phase.is_finite() {
        phase.clamp(0.0, VAT_MAX_PHASE_F32)
    } else {
        0.0
    };
    clamped_clip + clamped_phase
}

/// On-demand heap-allocated VAT crowd + Hero skinning world (`~1.98 MiB`, `0 B` in `.bss`).
pub struct AnimWorld {
    pub chunks: [AnimChunk4; ANIM_MAX_CHUNKS4],
    pub records: [RenderAnimRecord; RENDER_ANIM_MAX_INSTANCES],
    pub hero_table: RenderHeroTable,
    pub mask_anim_active: HiBitSet64,
    pub mask_hero_eligible: HiBitSet64,
    pub anim_chunk_base: u32,
    pub anim_cohort_first: u32,
    pub anim_cohort_count: u32,
    pub lod_dist_sq_thresholds: [f32; 2],
    pub clip_table_hash: u32,
    /// Per-clip normalized marker phase in `(0.0..1.0)`, or `< 0.0` when disabled.
    pub clip_marker_phase: [f32; 256],
    pub clip_marker_id: [u16; 256],
    /// Maps each currently promoted hero slot `0..hero_table.count` to its entity index.
    pub promoted_hero_entities: [u32; RENDER_HERO_MAX_COUNT],
}

impl AnimWorld {
    /// Allocates and initializes an [`AnimWorld`] directly on the heap via `alloc_zeroed`
    /// without staging ~2 MiB on 1 MiB Wasm/Windows stacks.
    pub fn boxed_initialized(
        anim_chunk_base: u32,
        anim_cohort_first: u32,
        anim_cohort_count: u32,
    ) -> Box<Self> {
        let layout = std::alloc::Layout::new::<Self>();
        // SAFETY: All fields are plain integer/float/POD arrays initialized immediately via `reset_in_place`.
        let ptr = unsafe { std::alloc::alloc_zeroed(layout) as *mut Self };
        if ptr.is_null() {
            std::alloc::handle_alloc_error(layout);
        }
        // SAFETY: `ptr` was allocated via the global allocator with `Layout::new::<Self>()`.
        let mut world = unsafe { Box::from_raw(ptr) };
        world.reset_in_place(anim_chunk_base, anim_cohort_first, anim_cohort_count);
        world
    }

    pub fn reset_in_place(
        &mut self,
        anim_chunk_base: u32,
        anim_cohort_first: u32,
        anim_cohort_count: u32,
    ) {
        self.chunks.fill(AnimChunk4::zeroed());
        self.records.fill(RenderAnimRecord::zeroed());
        self.hero_table = RenderHeroTable::zeroed();
        self.hero_table.magic = RENDER_HERO_TABLE_MAGIC;
        self.hero_table.max_heroes = RENDER_HERO_MAX_COUNT as u32;
        self.mask_anim_active.clear();
        self.mask_hero_eligible.clear();
        self.anim_chunk_base = anim_chunk_base;
        self.anim_cohort_first = anim_cohort_first;
        self.anim_cohort_count = anim_cohort_count;
        self.lod_dist_sq_thresholds = DEFAULT_LOD_DIST_SQ;
        self.clip_table_hash = DEFAULT_VAT_CLIP_TABLE_HASH;
        self.clip_marker_phase.fill(-1.0);
        self.clip_marker_id.fill(0);
        self.promoted_hero_entities.fill(u32::MAX);
    }

    /// Maps an AoSoA `entity_idx` to its `0..ANIM_MAX_ENTITIES` local index inside `chunks`.
    #[inline(always)]
    pub const fn anim_index_of(&self, entity_idx: u32) -> Option<usize> {
        let base_ent = self.anim_chunk_base.saturating_mul(4);
        if entity_idx < base_ent {
            return None;
        }
        let local = (entity_idx - base_ent) as usize;
        if local < ANIM_MAX_ENTITIES {
            Some(local)
        } else {
            None
        }
    }

    /// Reverse maps a local `anim_idx` (`0..ANIM_MAX_ENTITIES`) back to the AoSoA `entity_idx`.
    #[inline(always)]
    pub const fn entity_index_of(&self, anim_idx: u32) -> u32 {
        self.anim_chunk_base
            .saturating_mul(4)
            .saturating_add(anim_idx)
    }

    /// Configures a single entity's clip, playback rate, initial phase, variation, and flags.
    #[allow(clippy::too_many_arguments)]
    pub fn set_entity_clip(
        &mut self,
        entity_idx: u32,
        clip_a: u8,
        clip_b: u8,
        phase: f32,
        rate: f32,
        blend: f32,
        variation: f32,
        flags: u8,
        archetype_id: u8,
    ) -> bool {
        let Some(local) = self.anim_index_of(entity_idx) else {
            return false;
        };
        let c = local >> 2;
        let l = local & 3;
        let safe_phase = if phase.is_finite() {
            phase.clamp(0.0, VAT_MAX_PHASE_F32)
        } else {
            0.0
        };
        let safe_rate = if rate.is_finite() { rate.max(0.0) } else { 1.0 };
        let safe_blend = if blend.is_finite() {
            blend.clamp(0.0, VAT_MAX_PHASE_F32)
        } else {
            0.0
        };
        let safe_var = if variation.is_finite() {
            variation.clamp(0.0, 255.0)
        } else {
            0.0
        };

        let ch = &mut self.chunks[c];
        ch.phase_prev[l] = safe_phase;
        ch.phase_curr[l] = safe_phase;
        ch.rate[l] = safe_rate;
        ch.blend[l] = safe_blend;
        ch.variation[l] = safe_var;
        ch.clip_a[l] = clip_a;
        ch.clip_b[l] = clip_b;
        ch.flags[l] = flags;
        ch.archetype_id[l] = archetype_id;
        ch.marker_latched[l] = 0;

        self.mask_anim_active.insert(local as u32);
        if (flags & ANIM_FLAG_HERO) != 0 {
            self.mask_hero_eligible.insert(entity_idx);
        } else {
            self.mask_hero_eligible.remove(entity_idx);
        }
        true
    }

    /// Updates an animated entity's normalized shader effect intensity (`0.0..=1.0`) without
    /// modifying its active clip, phase, playback rate, blend, variation, or flags.
    #[inline]
    pub fn set_entity_fx(&mut self, entity_idx: u32, fx: f32) -> bool {
        let Some(local) = self.anim_index_of(entity_idx) else {
            return false;
        };
        let safe_fx = if fx.is_finite() {
            fx.clamp(0.0, 1.0)
        } else {
            0.0
        };
        self.chunks[local >> 2].fx[local & 3] = safe_fx;
        true
    }

    /// Removes animation/hero tracking for a despawned AoSoA entity.
    pub fn despawn_entity(&mut self, entity_idx: u32) {
        self.mask_hero_eligible.remove(entity_idx);
        if let Some(local) = self.anim_index_of(entity_idx) {
            let c = local >> 2;
            let l = local & 3;
            self.chunks[c].flags[l] = 0;
            self.chunks[c].rate[l] = 0.0;
            self.chunks[c].fx[l] = 0.0;
            self.mask_anim_active.remove(local as u32);
        }
    }

    /// Encodes the interpolated GPU [`RenderAnimRecord`] for `entity_idx` at sub-tick fraction `alpha`.
    #[inline]
    pub fn encode_record(&self, entity_idx: u32, alpha: f32) -> RenderAnimRecord {
        let Some(local) = self.anim_index_of(entity_idx) else {
            return RenderAnimRecord::zeroed();
        };
        let c = local >> 2;
        let l = local & 3;
        let ch = &self.chunks[c];
        let a = if alpha.is_finite() {
            alpha.clamp(0.0, 1.0)
        } else {
            0.0
        };
        let prev = ch.phase_prev[l];
        let curr = ch.phase_curr[l];
        let is_loop = (ch.flags[l] & ANIM_FLAG_LOOP) != 0;
        let mut phase = if is_loop && curr < prev {
            let unwrapped = curr + 1.0;
            let interp = prev + (unwrapped - prev) * a;
            if interp >= 1.0 {
                interp - 1.0
            } else {
                interp
            }
        } else {
            prev + (curr - prev) * a
        };
        if !phase.is_finite() {
            phase = 0.0;
        }
        phase = phase.clamp(0.0, VAT_MAX_PHASE_F32);

        RenderAnimRecord {
            clip_phase_a: encode_clip_phase(ch.clip_a[l], phase),
            clip_blend_b: encode_clip_phase(ch.clip_b[l], ch.blend[l]),
            variation: ch.variation[l],
            fx: ch.fx[l],
        }
    }

    /// Writes `RenderAnimHeader` metadata cleanly (strict IEEE, safe from `sim_init_configured`).
    pub fn write_header(
        &self,
        header: &mut RenderAnimHeader,
        anim_first_instance: u32,
        anim_instance_count: u32,
    ) {
        header.magic = RENDER_ANIM_MAGIC;
        header.flags = if !self.mask_anim_active.is_empty() {
            1
        } else {
            0
        } | if self.hero_table.count > 0 { 2 } else { 0 };
        header.anim_buf_byte_offset = (self.records.as_ptr() as usize) as u32;
        header.anim_first_instance = anim_first_instance;
        header.anim_instance_count = anim_instance_count.min(RENDER_ANIM_MAX_INSTANCES as u32);
        header.clip_table_hash = self.clip_table_hash;
        header.hero_table_byte_offset =
            ((&self.hero_table as *const RenderHeroTable) as usize) as u32;
        header.hero_count = self.hero_table.count.min(RENDER_HERO_MAX_COUNT as u32);
        header._reserved = [0; 8];
    }
}

/// Initializes `?mode=horde` (`mode = 3`): up to `40,000` VAT animated crowd entities across
/// buckets `8..13` (2 variants x 3 LODs) + up to `64` hero-eligible squad leaders (`<= 32` nearest
/// promoted into `RenderHeroTable`), optional `NavWorld` pursuit when `WORLD_FLAG_NAV_ENABLED`.
pub fn init_horde_world(
    config: &WorldConfig,
    cohorts: &[CohortArchetype],
    aosoa: &mut AoSoAWorld,
    anim: &mut AnimWorld,
    nav: Option<&mut NavWorld>,
    scene: &mut crate::static_scene::StaticScene,
) -> u32 {
    // Configure cohort archetypes for buckets `8..13` if caller didn't pre-fill them.
    for (idx, c) in cohorts.iter().enumerate() {
        if idx < aosoa.cohorts.len() && (c.mesh_id != 0 || c.material_id != 0 || c.flags != 0) {
            aosoa.cohorts[idx] = crate::aosoa::CohortArchetype {
                mesh_id: c.mesh_id,
                material_id: c.material_id,
            };
        }
    }
    for (offset, cohort) in aosoa.cohorts[8..14].iter_mut().enumerate() {
        if cohort.mesh_id == 0 && cohort.material_id == 0 {
            *cohort = crate::aosoa::CohortArchetype {
                mesh_id: offset as u32,
                material_id: (8 + offset) as u32,
            };
        }
    }

    let req_crowd = if config.light_capacity == 0 {
        HORDE_MAX_CROWD
    } else {
        config.light_capacity.min(HORDE_MAX_CROWD)
    };
    let base_entity =
        (anim.anim_chunk_base * 4).min((WORLD_MAX_ENTITIES as u32).saturating_sub(req_crowd));
    let crowd_count = req_crowd.min((WORLD_MAX_ENTITIES as u32).saturating_sub(base_entity));

    let cols = 200u32;
    let seed = config.seed.max(1);
    let mut rng = seed ^ 0x9E37_79B9;

    // Select up to 64 hero-eligible leaders distributed near inner/mid rings so up to 32 closest
    // get promoted cleanly into `RenderHeroTable` while overflow falls back to VAT.
    let hero_stride = (crowd_count / 64).max(1);

    for i in 0..crowd_count {
        let entity_idx = base_entity + i;
        let gx = (i % cols) as f32 - (cols as f32 * 0.5);
        let gz = (i / cols) as f32 - ((crowd_count / cols).max(1) as f32 * 0.5);

        rng ^= rng << 13;
        rng ^= rng >> 17;
        rng ^= rng << 5;
        let jx = ((rng & 0xFF) as f32) * (1.0 / 255.0) - 0.5;
        let jz = (((rng >> 8) & 0xFF) as f32) * (1.0 / 255.0) - 0.5;

        let px = gx * 0.95 + jx * 0.35;
        let pz = gz * 0.95 + jz * 0.35 - 12.0;
        let py = 0.0;

        let variant = (i & 1) as u8;
        let base_bucket = if variant == 0 {
            HORDE_BUCKET_VAR0_BASE
        } else {
            HORDE_BUCKET_VAR1_BASE
        };
        let yaw = ((rng >> 16) & 0xFFF) as f32 * (core::f32::consts::TAU / 4096.0);
        let (cos_h, sin_h) = det_cos_sin(yaw * 0.5);
        let quat = [0.0, sin_h, 0.0, cos_h];

        let vel_angle = yaw + 1.570_796_4;
        let (vc, vs) = det_cos_sin(vel_angle);
        let speed = 1.6 + (((rng >> 12) & 0xF) as f32) * 0.12;
        let vel = [vc * speed, 0.0, vs * speed];

        aosoa.spawn_entity_at(
            entity_idx,
            [px, py, pz],
            quat,
            1.0,
            0.75,
            vel,
            0.0,
            base_bucket,
            true,
        );
        aosoa.mask_tier_b_crowd.insert(entity_idx);
        aosoa.mask_lod_crowd.insert(entity_idx);

        let is_hero = i % hero_stride == 0 && (i / hero_stride) < 64;
        let flags = ANIM_FLAG_LOOP
            | ANIM_FLAG_PLAYING
            | if is_hero {
                ANIM_FLAG_HERO | ANIM_FLAG_EMIT_EVENTS
            } else {
                0
            };
        let phase0 = ((rng & 0x3FF) as f32) * (1.0 / 1024.0) * VAT_MAX_PHASE_F32;
        let rate = 0.85 + (((rng >> 10) & 0x1F) as f32) * 0.025;
        let variation = ((rng >> 20) & 0xFF) as f32;
        let clip_a = if is_hero { 1 } else { variant };

        anim.set_entity_clip(
            entity_idx, clip_a, clip_a, phase0, rate, 0.0, variation, flags, variant,
        );
    }

    if let Some(n) = nav {
        if (config.flags & WORLD_FLAG_NAV_ENABLED) != 0 {
            let desc = crate::nav::grid::NavGridDesc {
                origin: [-110.0, -110.0],
                cell_m: 1.0,
                w: 220,
                h: 220,
                y_lo: 0.05,
                y_hi: 2.2,
                inflate_m: crate::nav::grid::NAV_DEFAULT_INFLATE_M,
                flags_mask: crate::nav::grid::NAV_MASK_DEFAULT,
            };
            if desc.w as usize * desc.h as usize <= NAV_MAX_CELLS {
                n.apply_command(crate::nav::NavCommand::Configure(desc), scene, aosoa);
                n.apply_command(
                    crate::nav::NavCommand::SetGoal {
                        slot: 0,
                        x: config.camera_pos[0],
                        z: config.camera_pos[2],
                        flags: 1,
                    },
                    scene,
                    aosoa,
                );
                n.apply_command(
                    crate::nav::NavCommand::AssignBucket {
                        bucket_id: HORDE_BUCKET_VAR0_BASE,
                        slot: 0,
                        speed: 3.2,
                    },
                    scene,
                    aosoa,
                );
                n.apply_command(
                    crate::nav::NavCommand::AssignBucket {
                        bucket_id: HORDE_BUCKET_VAR1_BASE,
                        slot: 0,
                        speed: 3.0,
                    },
                    scene,
                    aosoa,
                );
            }
        }
    }

    crowd_count
}
