//! Wright-Phased 5-Ray Cross-Aperture `parry::Bvh` Acoustic Occlusion & Obstruction Scheduler.
//!
//! Ref:
//! - Ian Millington, *Artificial Intelligence for Games, 3rd Ed.*, Ch. 9 §9.1 (*Scheduling &
//!   Wright's Automatic Phasing*, pp. 697–701) & Ch. 10 (*Sense Management*, pp. 743–750).
//! - Mark Grimshaw, *The Acoustic Ecology of the First-Person Shooter*, Ch. 6 (*Obstruction vs Occlusion*).
//!
//! Enforces a deterministic flat budget of `<= 200` rays per 60 Hz simulation tick across up to
//! `64` spatialized 3D audio emitters:
//! - **Tier 0 (`<= 16` nearest/highest-priority voices)**: `frequency = 1` (`60 Hz`, `80` rays/tick).
//! - **Tier 1 (`<= 48` secondary voices)**: `frequency = 2` (`30 Hz`, Wright-phased into 2 buckets of
//!   `<= 24` voices = `120` rays/tick).

use crate::aosoa::AoSoAWorld;
use crate::physics::PhysicsBackend;
use engine_abi::{
    pack_bus_and_flags, AudioCommandPacket, AudioCommandPayload, AudioListenerRotPayload,
    AudioVoiceSpatialPayload, AUDIO_BUS_AMBIENCE, AUDIO_BUS_COMBAT, AUDIO_OP_PLAY_VOICE,
    AUDIO_OP_SET_LISTENER_POS, AUDIO_OP_SET_LISTENER_ROT, AUDIO_OP_STOP_VOICE,
    AUDIO_OP_UPDATE_VOICE_SPATIAL, AUDIO_WASM_INBOX_CAPACITY,
};
use glam::{Quat, Vec3};

/// Maximum active spatialized 3D voices tracked concurrently (`64`, matching `audio-dsp`).
pub const MAX_SPATIAL_VOICES: usize = 64;
/// Cross-aperture lateral probe offset in meters (`1.45 m` > `1.10 m` inner pillar half-width,
/// allowing parallel horizontal rays to diffract around pillars while hitting `12.8m` chamber walls!).
pub const ACOUSTIC_APERTURE_RADIUS_M: f32 = 1.45;
/// Hard ceiling on QBVH acoustic rays cast in any single 60 Hz simulation tick (`200`).
pub const MAX_ACOUSTIC_RAYS_PER_TICK: u32 = 200;

/// Built-in procedural audio bank asset IDs matching `engine-audio-dsp`'s resident bank:
/// `0=RifleShot, 1=RicochetImpact, 2=FootstepConcrete, 3=Explosion, 4=CriticalPing, 6=CombatMusicStem, 7=DecorrelatedWindAmbience`.
pub const SFX_ASSET_PROJECTILE_FIRE: u32 = 0;
pub const SFX_ASSET_PILLAR_BEACON: u32 = 4;
pub const SFX_ASSET_CHAMBER_HUM: u32 = 6;
pub const SFX_ASSET_ARENA_DRONE: u32 = 7;

/// Evaluated psychoacoustic transmission state from a 5-ray cross-aperture probe.
#[derive(Copy, Clone, Debug, Default)]
pub struct AcousticProbeResult {
    /// `[0.0..1.0]` direct-path obstacle block (`800–1500 Hz` direct SVF LPF, full reverb).
    pub obstruction: f32,
    /// `[0.0..1.0]` room/wall enclosure (`<= 500 Hz` direct + reverb send cut).
    pub occlusion: f32,
    /// `[0.0..1.0]` auxiliary FDN room reverb send gain.
    pub reverb_send: f32,
    /// Number of rays cast during this probe (`0` or `5`).
    pub rays_cast: u32,
}

#[derive(Copy, Clone)]
pub struct SpatialEmitterSlot {
    pub active: bool,
    pub voice_id: u16,
    pub asset_id: u32,
    pub bus_id: u8,
    pub priority_tier: u8,
    pub looping: bool,
    /// Optional AoSoA `entity_id` tracking dynamic moving emitters (`u32::MAX` = static world pos).
    pub attached_entity: u32,
    pub world_pos: [f32; 3],
    pub base_gain: f32,
    /// Q8.8 pitch ratio (`0x0100 = 1.0x`), preserved across per-frame spatial updates.
    pub pitch_q8_8: u16,
    /// Remaining ticks for one-shot voices (`0` = persistent/looping).
    pub remaining_ticks: u16,
    /// Scheduling period in 60 Hz ticks (`1` = 60 Hz, `2` = 30 Hz).
    pub frequency: u8,
    /// Assigned via Wright's minimum-load dry-run lookahead (`0..frequency`).
    pub phase: u8,
    pub cached_obstruction: u16,
    pub cached_occlusion: u16,
    pub cached_reverb_send: u16,
    /// Set when position or occlusion changed during the current frame's fixed ticks;
    /// flushed at most once per display frame to avoid redundant multi-substep packets.
    pub dirty_spatial: bool,
}

impl SpatialEmitterSlot {
    pub const fn empty(slot_idx: u16) -> Self {
        Self {
            active: false,
            voice_id: slot_idx,
            asset_id: 0,
            bus_id: AUDIO_BUS_COMBAT,
            priority_tier: 2,
            looping: false,
            attached_entity: u32::MAX,
            world_pos: [0.0; 3],
            base_gain: 0.8,
            pitch_q8_8: 0x0100,
            remaining_ticks: 0,
            frequency: 2,
            phase: 0,
            cached_obstruction: 0,
            cached_occlusion: 0,
            cached_reverb_send: 22_000,
            dirty_spatial: false,
        }
    }
}

/// Evaluates a 5-Ray Cross-Aperture psychoacoustic probe from `listener_pos` to `emitter_pos`.
///
/// Distinguishes:
/// - **Obstruction** (e.g. `1.2m` wide pillar blocking center ray while lateral aperture rays
///   pass unobstructed -> high `obstruction`, low `occlusion`, reverb preserved), vs.
/// - **Occlusion** (e.g. sealed concrete chamber blocking center + all 4 lateral aperture rays
///   -> high `occlusion`, reverb send attenuated).
pub fn probe_5ray_cross_aperture<B: PhysicsBackend>(
    physics: &B,
    listener_pos: Vec3,
    emitter_pos: Vec3,
) -> AcousticProbeResult {
    let delta = emitter_pos - listener_pos;
    let dist = delta.length();
    if !dist.is_finite() || dist <= 0.35 {
        return AcousticProbeResult {
            obstruction: 0.0,
            occlusion: 0.0,
            reverb_send: 0.38,
            rays_cast: 0,
        };
    }

    let dir = delta / dist;
    // Shrink segment slightly at both ends (`0.12 m`) so emitters near floors/walls don't self-hit
    let ray_len = (dist - 0.24).max(0.05);
    let start_center = listener_pos + dir * 0.12;

    // Build orthonormal transverse aperture basis `(right, up) perp dir`
    let ref_up = if dir.y.abs() < 0.92 { Vec3::Y } else { Vec3::X };
    let right = dir.cross(ref_up).normalize_or_zero() * ACOUSTIC_APERTURE_RADIUS_M;
    let up = right.cross(dir).normalize_or_zero() * ACOUSTIC_APERTURE_RADIUS_M;

    // Ray 0: Direct line-of-sight center ray
    let center_hit = physics.cast_acoustic_ray(start_center.to_array(), dir.to_array(), ray_len);
    let mut rays_cast = 1u32;

    // Rays 1..5: 4 Cross-Aperture diffraction/enclosure rays (`+right`, `-right`, `+up`, `-up`)
    let offsets = [right, -right, up, -up];
    let mut lateral_hits = 0u32;
    let mut enclosure_wall_hits = 0u32;
    let mut max_absorption = center_hit.map(|h| h.absorption).unwrap_or(0.0);
    let has_center = center_hit.is_some();
    let center_not_embedded = center_hit.is_none_or(|h| h.toi > 1.0e-4);
    if center_hit.map(|h| h.is_enclosure_wall).unwrap_or(false) {
        enclosure_wall_hits += 1;
    }

    // Minimum clearance above the `y = 0.0` arena floor so the `-up` aperture ray never starts
    // or ends underground inside the floor collider when listener/emitter height is `< 1.45 m`.
    const FLOOR_CLEARANCE_Y: f32 = 0.15;

    for off in &offsets {
        let raw_l = listener_pos + *off + dir * 0.12;
        let raw_e = emitter_pos + *off;
        let (r_orig, r_dir, r_len) = if raw_l.y < FLOOR_CLEARANCE_Y || raw_e.y < FLOOR_CLEARANCE_Y {
            let cl_l = Vec3::new(raw_l.x, raw_l.y.max(FLOOR_CLEARANCE_Y), raw_l.z);
            let cl_e = Vec3::new(raw_e.x, raw_e.y.max(FLOOR_CLEARANCE_Y), raw_e.z);
            let seg = cl_e - cl_l;
            let slen = seg.length();
            if slen <= 0.17 {
                continue;
            }
            (cl_l, seg / slen, (slen - 0.12).max(0.05))
        } else {
            // Unclamped parallel ray shares identical direction & length with center ray (0 extra sqrt/div)
            (raw_l, dir, ray_len)
        };
        rays_cast += 1;
        if let Some(hit) = physics.cast_acoustic_ray(r_orig.to_array(), r_dir.to_array(), r_len) {
            // If the listener itself is not embedded inside solid geometry (`center_not_embedded`),
            // yet a lateral aperture offset started embedded inside an *unrelated* adjacent wall/jamb
            // (`toi <= 1e-4` and `hit.leaf_id != center_hit.leaf_id`), ignore that self-clipped
            // offset so standing beside a chamber wall while blocked by a pillar never falsely cuts
            // reverb — while preserving full occlusion when the lateral offset enters the *same*
            // occluding wall slab at an oblique wall-hug angle!
            if center_not_embedded
                && hit.toi <= 1.0e-4
                && center_hit.is_none_or(|ch| ch.leaf_id != hit.leaf_id)
            {
                continue;
            }
            lateral_hits += 1;
            if hit.absorption > max_absorption {
                max_absorption = hit.absorption;
            }
            if hit.is_enclosure_wall {
                enclosure_wall_hits += 1;
            }
        }
    }

    let lat_ratio = (lateral_hits as f32) * 0.25;
    let wall_ratio = (enclosure_wall_hits as f32) * 0.20;

    let (obstruction, occlusion) = if has_center && enclosure_wall_hits > 0 {
        // Blocked by room/enclosure wall: smooth monotonic ramp across `lateral_hits` & `enclosure_wall_hits`
        // eliminating sharp cliffs when stepping past doorway/corner edges.
        let occ = (max_absorption * (0.20 + 0.80 * lat_ratio) * (0.35 + 0.65 * wall_ratio))
            .clamp(0.0, 0.98);
        let obs = ((0.68 + 0.30 * lat_ratio) * max_absorption.max(0.85)).clamp(occ, 1.0);
        (obs, occ)
    } else if has_center {
        // Standalone obstacle (inner OR wide outer pillar, `enclosure_wall_hits == 0`):
        // strong direct-path obstruction while preserving open-arena diffuse room reverb!
        let obs = ((0.65 + 0.28 * lat_ratio) * max_absorption.max(0.85)).clamp(0.0, 1.0);
        let occ = (0.20 * lat_ratio).clamp(0.0, 0.20);
        (obs, occ)
    } else {
        // Direct path open; grazing lateral obstacle adds subtle edge diffraction
        (0.22 * lat_ratio, 0.04 * lat_ratio)
    };

    // Per Grimshaw Ch. 6: Obstruction preserves room reverb send, whereas Occlusion attenuates
    // reverb send alongside direct low-pass cutoff.
    let reverb_send = (0.38 * (1.0 - 0.78 * occlusion)).clamp(0.04, 0.65);

    AcousticProbeResult {
        obstruction,
        occlusion,
        reverb_send,
        rays_cast,
    }
}

#[inline(always)]
fn quantize_unorm16(val: f32) -> u16 {
    (val.clamp(0.0, 1.0) * 65535.0 + 0.5) as u16
}

/// Zero-allocation Wright-phased spatial audio & acoustic raycast scheduler.
pub struct AcousticScheduler {
    slots: [SpatialEmitterSlot; MAX_SPATIAL_VOICES],
    outbox_count: usize,
    outbox_dropped_count: u32,
    last_tick_rays_cast: u32,
    one_shot_rover: usize,
    ray_rover: usize,
    /// Reserved `[base, base+1]` slot pair written with `SET_LISTENER_POS` + `SET_LISTENER_ROT`
    /// so listener pose always precedes tick-emitted `PLAY_VOICE`/`STOP_VOICE` packets.
    listener_slot_base: Option<usize>,
}

impl Default for AcousticScheduler {
    #[inline]
    fn default() -> Self {
        Self::new()
    }
}

impl AcousticScheduler {
    pub const fn new() -> Self {
        let mut slots = [SpatialEmitterSlot::empty(0); MAX_SPATIAL_VOICES];
        let mut i = 0;
        while i < MAX_SPATIAL_VOICES {
            slots[i] = SpatialEmitterSlot::empty(i as u16);
            i += 1;
        }
        Self {
            slots,
            outbox_count: 0,
            outbox_dropped_count: 0,
            last_tick_rays_cast: 0,
            one_shot_rover: 24,
            ray_rover: 0,
            listener_slot_base: None,
        }
    }

    pub fn reset(&mut self) {
        for (i, slot) in self.slots.iter_mut().enumerate() {
            *slot = SpatialEmitterSlot::empty(i as u16);
        }
        self.outbox_count = 0;
        self.outbox_dropped_count = 0;
        self.last_tick_rays_cast = 0;
        self.one_shot_rover = 24;
        self.ray_rover = 0;
        self.listener_slot_base = None;
    }

    #[inline]
    pub fn begin_frame_outbox(&mut self) {
        self.outbox_count = 0;
        self.listener_slot_base = None;
    }

    /// Reserves two contiguous outbox slots (`[base, base+1]`) at the head of the frame's tick
    /// emissions so `SET_LISTENER_POS` and `SET_LISTENER_ROT` are stamped *ahead* of any
    /// tick-emitted `PLAY_VOICE` / `STOP_VOICE` packets.
    #[inline]
    pub fn reserve_listener_slots(
        &mut self,
        outbox: &mut [AudioCommandPacket; AUDIO_WASM_INBOX_CAPACITY],
    ) {
        if self.listener_slot_base.is_none() && (self.outbox_count + 2) <= AUDIO_WASM_INBOX_CAPACITY
        {
            let base = self.outbox_count;
            outbox[base] = AudioCommandPacket::nop();
            outbox[base + 1] = AudioCommandPacket::nop();
            self.outbox_count += 2;
            self.listener_slot_base = Some(base);
        }
    }

    #[inline]
    pub const fn outbox_len(&self) -> u32 {
        self.outbox_count as u32
    }

    #[inline]
    pub const fn outbox_dropped_count(&self) -> u32 {
        self.outbox_dropped_count
    }

    #[inline]
    pub const fn last_tick_rays_cast(&self) -> u32 {
        self.last_tick_rays_cast
    }

    #[inline]
    fn push_packet(
        &mut self,
        outbox: &mut [AudioCommandPacket; AUDIO_WASM_INBOX_CAPACITY],
        pkt: AudioCommandPacket,
    ) {
        if self.outbox_count < AUDIO_WASM_INBOX_CAPACITY {
            outbox[self.outbox_count] = pkt;
            self.outbox_count += 1;
        } else {
            self.outbox_dropped_count = self.outbox_dropped_count.wrapping_add(1);
        }
    }

    /// Wright's Automatic Phasing Method (Millington Ch. 9 §9.1, pp. 700–701):
    /// Performs a dry-run lookahead over `0..frequency` future phase buckets and selects
    /// the phase with the fewest scheduled voice raycast probes.
    fn select_wright_optimal_phase(&self, frequency: u8) -> u8 {
        if frequency <= 1 {
            return 0;
        }
        let mut best_phase = 0u8;
        let mut min_load = u32::MAX;
        for candidate_phase in 0..frequency {
            let mut load = 0u32;
            for s in &self.slots {
                if s.active {
                    let sf = s.frequency.max(1);
                    if (candidate_phase % sf) == (s.phase % sf) {
                        load += 1;
                    }
                }
            }
            if load < min_load {
                min_load = load;
                best_phase = candidate_phase;
            }
        }
        best_phase
    }

    /// Spawns initial spatialized 3D scene beacons (`0..24` persistent slots):
    /// - Slot `0`: Looping generator inside the Sealed Acoustic Occlusion Chamber `(30.0, 2.0, -30.0)`
    /// - Slots `1..9`: 8 looping beacons behind the 8 inner acoustic diffraction pillars
    /// - Slots `9..24`: 15 dynamic beacons attached directly to moving Tier-A rigid-body entities!
    pub fn seed_scene_emitters<B: PhysicsBackend>(
        &mut self,
        physics: &B,
        world: &AoSoAWorld,
        listener_pos: Vec3,
        outbox: &mut [AudioCommandPacket; AUDIO_WASM_INBOX_CAPACITY],
    ) {
        // Slot 0: Acoustic Occlusion Chamber Beacon at `(30.0, 2.0, -30.0)`
        self.register_persistent_voice(
            0,
            SFX_ASSET_CHAMBER_HUM,
            AUDIO_BUS_AMBIENCE,
            4,
            u32::MAX,
            [30.0, 2.0, -30.0],
            0.85,
            1, // Tier-0 60 Hz
            physics,
            listener_pos,
            outbox,
        );

        // Slots 1..9: Inner Pillar Diffraction Beacons (placed just outside the 22m pillar ring at 27m)
        for k in 0..8 {
            let angle = (k as f32) * (core::f32::consts::TAU / 8.0);
            let (c, s) = crate::physics::det_cos_sin(angle);
            let pos = [27.0 * c, 1.8, 27.0 * s];
            let freq = if k < 4 { 1 } else { 2 };
            self.register_persistent_voice(
                1 + k,
                SFX_ASSET_PILLAR_BEACON,
                AUDIO_BUS_AMBIENCE,
                3,
                u32::MAX,
                pos,
                0.72,
                freq,
                physics,
                listener_pos,
                outbox,
            );
        }

        // Slots 9..24: 15 Dynamic Entity-Attached Beacons
        for i in 0..15 {
            let entity_id = 100 + (i as u32) * 120;
            let pos = world.entity_position(entity_id);
            let freq = if i < 7 { 1 } else { 2 };
            self.register_persistent_voice(
                9 + i,
                SFX_ASSET_ARENA_DRONE,
                AUDIO_BUS_COMBAT,
                2,
                entity_id,
                pos,
                0.65,
                freq,
                physics,
                listener_pos,
                outbox,
            );
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn register_persistent_voice<B: PhysicsBackend>(
        &mut self,
        slot_idx: usize,
        asset_id: u32,
        bus_id: u8,
        priority_tier: u8,
        attached_entity: u32,
        pos: [f32; 3],
        base_gain: f32,
        frequency: u8,
        physics: &B,
        listener_pos: Vec3,
        outbox: &mut [AudioCommandPacket; AUDIO_WASM_INBOX_CAPACITY],
    ) {
        let phase = self.select_wright_optimal_phase(frequency);
        let probe = probe_5ray_cross_aperture(physics, listener_pos, Vec3::from_array(pos));

        let obs_u16 = quantize_unorm16(probe.obstruction);
        let occ_u16 = quantize_unorm16(probe.occlusion);
        let rev_u16 = quantize_unorm16(probe.reverb_send);
        // Emit dry source level; `engine-audio-dsp` is the single source of truth for distance rolloff!
        let gain_u16 = quantize_unorm16(base_gain);

        self.slots[slot_idx] = SpatialEmitterSlot {
            active: true,
            voice_id: slot_idx as u16,
            asset_id,
            bus_id,
            priority_tier,
            looping: true,
            attached_entity,
            world_pos: pos,
            base_gain,
            pitch_q8_8: 0x0100,
            remaining_ticks: 0,
            frequency,
            phase,
            cached_obstruction: obs_u16,
            cached_occlusion: occ_u16,
            cached_reverb_send: rev_u16,
            dirty_spatial: false,
        };

        self.push_packet(
            outbox,
            AudioCommandPacket {
                opcode: AUDIO_OP_PLAY_VOICE,
                bus_and_flags: pack_bus_and_flags(bus_id, priority_tier, true, true),
                voice_id: slot_idx as u16,
                asset_or_tick: asset_id,
                payload: AudioCommandPayload {
                    voice: AudioVoiceSpatialPayload {
                        pos_xyz: pos,
                        gain_unorm16: gain_u16,
                        pitch_q8_8: 0x0100,
                        obstruction_unorm16: obs_u16,
                        occlusion_unorm16: occ_u16,
                        reverb_send_unorm16: rev_u16,
                        fade_samples_u16: 384,
                    },
                },
            },
        );
    }

    /// Triggers an immediate spatialized `AUDIO_OP_PLAY_VOICE` combat sound attached to a newly
    /// fired projectile (`slots[24..64]` round-robin voice pool, zero heap allocation).
    pub fn emit_projectile_fire_voice(
        &mut self,
        projectile_entity_id: u32,
        origin: [f32; 3],
        outbox: &mut [AudioCommandPacket; AUDIO_WASM_INBOX_CAPACITY],
    ) -> u16 {
        let slot_idx = 24 + (self.one_shot_rover % (MAX_SPATIAL_VOICES - 24));
        self.one_shot_rover = self.one_shot_rover.wrapping_add(1);

        // Deactivate target slot BEFORE Wright phase selection so a recycled slot never
        // double-counts its own previous phase load.
        self.slots[slot_idx].active = false;
        let phase = self.select_wright_optimal_phase(2);
        let voice_id = slot_idx as u16;
        let gain_u16 = quantize_unorm16(0.92);
        let rev_u16 = quantize_unorm16(0.32);
        let pitch_q8_8 = 0x0104; // Slight +1.5% crisp transient pitch

        self.slots[slot_idx] = SpatialEmitterSlot {
            active: true,
            voice_id,
            asset_id: SFX_ASSET_PROJECTILE_FIRE,
            bus_id: AUDIO_BUS_COMBAT,
            priority_tier: 4,
            looping: false,
            attached_entity: projectile_entity_id,
            world_pos: origin,
            base_gain: 0.92,
            pitch_q8_8,
            remaining_ticks: 120, // 2.0 seconds tracking lifetime @ 60 Hz
            frequency: 2,
            phase,
            cached_obstruction: 0,
            cached_occlusion: 0,
            cached_reverb_send: rev_u16,
            dirty_spatial: false,
        };

        self.push_packet(
            outbox,
            AudioCommandPacket {
                opcode: AUDIO_OP_PLAY_VOICE,
                bus_and_flags: pack_bus_and_flags(AUDIO_BUS_COMBAT, 4, false, true),
                voice_id,
                asset_or_tick: SFX_ASSET_PROJECTILE_FIRE,
                payload: AudioCommandPayload {
                    voice: AudioVoiceSpatialPayload {
                        pos_xyz: origin,
                        gain_unorm16: gain_u16,
                        pitch_q8_8,
                        obstruction_unorm16: 0,
                        occlusion_unorm16: 0,
                        reverb_send_unorm16: rev_u16,
                        fade_samples_u16: 384,
                    },
                },
            },
        );
        voice_id
    }

    /// Advances one fixed 60 Hz simulation tick: expires one-shot voices (emitting immediate
    /// `AUDIO_OP_STOP_VOICE`), tracks dynamic entity positions, and runs Wright-phased 5-ray
    /// BVH occlusion probes (`<= 200` rays/tick guaranteed) prioritized by `priority_tier` with
    /// round-robin roving fairness so high-priority combat voices are never starved.
    pub fn step_60hz_acoustics_tick<B: PhysicsBackend>(
        &mut self,
        tick: u32,
        listener_pos: Vec3,
        physics: &B,
        world: &AoSoAWorld,
        outbox: &mut [AudioCommandPacket; AUDIO_WASM_INBOX_CAPACITY],
    ) {
        // Pass 1: Expire finished one-shot voices & sync dynamic positions across all 64 slots.
        for idx in 0..MAX_SPATIAL_VOICES {
            if !self.slots[idx].active {
                continue;
            }

            if !self.slots[idx].looping && self.slots[idx].remaining_ticks > 0 {
                self.slots[idx].remaining_ticks -= 1;
                if self.slots[idx].remaining_ticks == 0 {
                    self.slots[idx].active = false;
                    self.slots[idx].dirty_spatial = false;
                    let vid = self.slots[idx].voice_id;
                    self.push_packet(
                        outbox,
                        AudioCommandPacket {
                            opcode: AUDIO_OP_STOP_VOICE,
                            bus_and_flags: 0,
                            voice_id: vid,
                            asset_or_tick: tick,
                            payload: AudioCommandPayload { raw_words: [0; 6] },
                        },
                    );
                    continue;
                }
            }

            let attached = self.slots[idx].attached_entity;
            if attached != u32::MAX {
                let new_pos = world.entity_position(attached);
                if new_pos != self.slots[idx].world_pos {
                    self.slots[idx].world_pos = new_pos;
                    self.slots[idx].dirty_spatial = true;
                }
            }
        }

        // Pass 2: Cast scheduled 5-ray acoustic probes in descending `priority_tier` order
        // (`5` down to `0`) with a roving slot offset so budget saturation never starves upper slots.
        let mut rays_used = 0u32;
        let start = self.ray_rover % MAX_SPATIAL_VOICES;
        'budget: for tier in (0u8..=5u8).rev() {
            for offset in 0..MAX_SPATIAL_VOICES {
                if (rays_used + 5) > MAX_ACOUSTIC_RAYS_PER_TICK {
                    break 'budget;
                }
                let idx = (start + offset) % MAX_SPATIAL_VOICES;
                let slot = &self.slots[idx];
                if !slot.active || slot.priority_tier.min(5) != tier {
                    continue;
                }
                let freq = slot.frequency.max(1) as u32;
                let phase = (slot.phase as u32) % freq;
                if (tick % freq) == phase {
                    let emitter_vec = Vec3::from_array(slot.world_pos);
                    let probe = probe_5ray_cross_aperture(physics, listener_pos, emitter_vec);
                    rays_used += probe.rays_cast;
                    self.slots[idx].cached_obstruction = quantize_unorm16(probe.obstruction);
                    self.slots[idx].cached_occlusion = quantize_unorm16(probe.occlusion);
                    self.slots[idx].cached_reverb_send = quantize_unorm16(probe.reverb_send);
                    self.slots[idx].dirty_spatial = true;
                }
            }
        }
        self.ray_rover = (start + 1) % MAX_SPATIAL_VOICES;
        self.last_tick_rays_cast = rays_used;
    }

    #[inline]
    fn make_listener_packets(
        tick: u32,
        listener_pos: Vec3,
        listener_rot: Quat,
    ) -> (AudioCommandPacket, AudioCommandPacket) {
        let pos_pkt = AudioCommandPacket {
            opcode: AUDIO_OP_SET_LISTENER_POS,
            bus_and_flags: 0,
            voice_id: 0xFFFF,
            asset_or_tick: tick,
            payload: AudioCommandPayload {
                voice: AudioVoiceSpatialPayload {
                    pos_xyz: listener_pos.to_array(),
                    gain_unorm16: 65535,
                    pitch_q8_8: 0x0100,
                    obstruction_unorm16: 0,
                    occlusion_unorm16: 0,
                    reverb_send_unorm16: 0,
                    fade_samples_u16: 0,
                },
            },
        };
        let rot_pkt = AudioCommandPacket {
            opcode: AUDIO_OP_SET_LISTENER_ROT,
            bus_and_flags: 0,
            voice_id: 0xFFFF,
            asset_or_tick: tick,
            payload: AudioCommandPayload {
                rot: AudioListenerRotPayload {
                    quat_xyzw: listener_rot.to_array(),
                    _reserved: [0; 4],
                },
            },
        };
        (pos_pkt, rot_pkt)
    }

    /// Emits only `SetListenerPos` + `SetListenerRot` (2 packets) on 120Hz+ interpolation-only
    /// display frames (`steps_taken == 0`) when the camera moved or rotated, keeping binaural
    /// head-tracking locked to the presentation frame rate.
    pub fn flush_listener_only(
        &mut self,
        tick: u32,
        listener_pos: Vec3,
        listener_rot: Quat,
        outbox: &mut [AudioCommandPacket; AUDIO_WASM_INBOX_CAPACITY],
    ) {
        let (pos_pkt, rot_pkt) = Self::make_listener_packets(tick, listener_pos, listener_rot);
        if let Some(base) = self.listener_slot_base.take() {
            outbox[base] = pos_pkt;
            outbox[base + 1] = rot_pkt;
        } else {
            self.push_packet(outbox, pos_pkt);
            self.push_packet(outbox, rot_pkt);
        }
    }

    /// Emits `SetListenerPos`, `SetListenerRot`, and coalesced `UpdateVoiceSpatial` packets
    /// **once per render frame** (after the Fiedler accumulator loop), preventing 3x redundant
    /// packets and Mode B 128-packet batch overflows during multi-substep frames.
    pub fn flush_frame_spatial_packets(
        &mut self,
        tick: u32,
        listener_pos: Vec3,
        listener_rot: Quat,
        outbox: &mut [AudioCommandPacket; AUDIO_WASM_INBOX_CAPACITY],
    ) {
        // 1. Publish latest 3D Listener Position & Orientation once per frame
        self.flush_listener_only(tick, listener_pos, listener_rot, outbox);

        // 2. Emit at most one coalesced spatial update per active dirty voice (`<= 64` packets)
        // Emits dry source `base_gain` so `engine-audio-dsp` is the sole authority for distance rolloff.
        for idx in 0..MAX_SPATIAL_VOICES {
            if !self.slots[idx].active || !self.slots[idx].dirty_spatial {
                continue;
            }
            self.slots[idx].dirty_spatial = false;
            let s = self.slots[idx];
            self.push_packet(
                outbox,
                AudioCommandPacket {
                    opcode: AUDIO_OP_UPDATE_VOICE_SPATIAL,
                    bus_and_flags: pack_bus_and_flags(s.bus_id, s.priority_tier, s.looping, true),
                    voice_id: s.voice_id,
                    asset_or_tick: tick,
                    payload: AudioCommandPayload {
                        voice: AudioVoiceSpatialPayload {
                            pos_xyz: s.world_pos,
                            gain_unorm16: quantize_unorm16(s.base_gain),
                            pitch_q8_8: s.pitch_q8_8,
                            obstruction_unorm16: s.cached_obstruction,
                            occlusion_unorm16: s.cached_occlusion,
                            reverb_send_unorm16: s.cached_reverb_send,
                            fade_samples_u16: 384,
                        },
                    },
                },
            );
        }
    }

    /// Convenience helper running both one 60 Hz acoustic tick and per-frame spatial flush.
    pub fn step_60hz_acoustics<B: PhysicsBackend>(
        &mut self,
        tick: u32,
        listener_pos: Vec3,
        listener_rot: Quat,
        physics: &B,
        world: &AoSoAWorld,
        outbox: &mut [AudioCommandPacket; AUDIO_WASM_INBOX_CAPACITY],
    ) {
        self.step_60hz_acoustics_tick(tick, listener_pos, physics, world, outbox);
        self.flush_frame_spatial_packets(tick, listener_pos, listener_rot, outbox);
    }
}
