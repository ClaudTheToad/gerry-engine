//! Vertical Slice `"THE VAULT DOOR"` (`mode = 2`, `#[cfg(feature = "dim3")]`).
//!
//! Heap-allocated on demand (`Option<Box<SliceWorld>>`) so Stress, Empty, and Horde modes
//! pay `0 B` `.bss` and `0 B` heap.

#[cfg(feature = "vertical-slice")]
pub mod bullets;
#[cfg(feature = "vertical-slice")]
pub mod director;
#[cfg(feature = "vertical-slice")]
pub mod enemies;
#[cfg(feature = "vertical-slice")]
pub mod level;
#[cfg(feature = "vertical-slice")]
pub mod player;
#[cfg(feature = "vertical-slice")]
pub mod state;
#[cfg(feature = "vertical-slice")]
pub mod weapon;

#[cfg(feature = "vertical-slice")]
mod inner {
    use super::bullets::SliceBullets;
    use super::director::SliceDirector;
    use super::enemies::{SliceEnemies, SLICE_PLAYER_ENTITY_ID};
    use super::level::{
        SLICE_PLAYER_SPAWN, SLICE_REVEAL_EMITTER_POS, SLICE_SOLID_CELL_M, SLICE_SOLID_H,
        SLICE_SOLID_ORIGIN, SLICE_SOLID_W,
    };
    use super::player::{SlicePlayer, PLAYER_EYE_HEIGHT_M};
    use super::state::{compute_slice_state_hash, publish_slice_state};
    use super::weapon::SliceWeapon;
    use crate::acoustics::{
        AcousticScheduler, SFX_ASSET_ARENA_DRONE, SFX_ASSET_CHAMBER_HUM, SFX_ASSET_PILLAR_BEACON,
        SFX_ASSET_PROJECTILE_FIRE,
    };
    use crate::ai::AiWorld;
    use crate::anim::push_game_event_opt;
    use crate::aosoa::AoSoAWorld;
    use crate::arena::FrameBumpArena;
    use crate::nav::grid::{NavGridDesc, NAV_DEFAULT_INFLATE_M, NAV_MASK_DEFAULT};
    use crate::nav::{NavCommand, NavWorld};
    use crate::physics::PhysicsBackend;
    use crate::static_scene::StaticScene;
    use gerry_abi::{
        AiBudgetConfig, AudioCommandPacket, DebugDrawBuffer, GameEvent, GameEventBuffer,
        GameUiStateBuffer, InputFrameState, SliceStateHeader, AUDIO_BUS_AMBIENCE, AUDIO_BUS_COMBAT,
        AUDIO_PITCH_Q4_12_ONE, AUDIO_WASM_INBOX_CAPACITY, GAME_EVENT_SLICE_PICKUP,
        GAME_EVENT_SLICE_PLAYER_HIT, GAME_EVENT_SLICE_SOUND_CAPTION,
    };
    use glam::Vec3;

    /// Canonical voice tokens (`100..104`) for the 4 Arena C reveal acoustic beacons.
    pub const SLICE_REVEAL_VOICE_TOKENS: [u16; 4] = [100, 101, 102, 103];

    pub struct SliceWorld {
        pub difficulty: u32,
        pub seed: u32,
        pub player: SlicePlayer,
        pub weapon: SliceWeapon,
        pub bullets: SliceBullets,
        pub enemies: SliceEnemies,
        pub director: SliceDirector,
        pub state_hash: u64,
    }

    impl SliceWorld {
        #[allow(clippy::too_many_arguments)]
        pub fn boxed_new<B: PhysicsBackend>(
            difficulty: u32,
            seed: u32,
            aosoa: &mut AoSoAWorld,
            physics: &mut B,
            acoustics: &mut AcousticScheduler,
            nav: Option<&mut NavWorld>,
            ai: Option<&mut AiWorld>,
            outbox: &mut [AudioCommandPacket; AUDIO_WASM_INBOX_CAPACITY],
            listener_pos: Vec3,
        ) -> Box<Self> {
            let player = SlicePlayer::new(difficulty, SLICE_PLAYER_SPAWN);
            let weapon = SliceWeapon::new(seed);
            let bullets = SliceBullets::new(difficulty, physics.static_scene());
            let enemies = SliceEnemies::new(difficulty, aosoa);
            let director = SliceDirector::new(aosoa);

            // Spawn invisible non-renderable AoSoA player anchor for AiWorld perception/targeting.
            aosoa.spawn_entity_at(
                SLICE_PLAYER_ENTITY_ID,
                [
                    SLICE_PLAYER_SPAWN[0],
                    (SLICE_PLAYER_SPAWN[1] - 1.2).max(0.1),
                    SLICE_PLAYER_SPAWN[2],
                ],
                [0.0, 0.0, 0.0, 1.0],
                0.42,
                0.42,
                [0.0; 3],
                0.0,
                0,
                false,
            );
            if let Some(ai_w) = ai {
                ai_w.auto_integrate_positions = false;
                enemies.configure_ai(ai_w);
            }

            // Configure NavWorld Arena C + Corridor B walkable flow grid if present
            if let Some(n) = nav {
                let desc = NavGridDesc {
                    origin: SLICE_SOLID_ORIGIN,
                    cell_m: SLICE_SOLID_CELL_M,
                    w: SLICE_SOLID_W,
                    h: SLICE_SOLID_H,
                    y_lo: 0.05,
                    y_hi: 2.2,
                    inflate_m: NAV_DEFAULT_INFLATE_M,
                    flags_mask: NAV_MASK_DEFAULT,
                };
                let scene: &mut StaticScene = physics.static_scene_mut();
                n.apply_command(NavCommand::Configure(desc), scene, aosoa);
                n.apply_command(
                    NavCommand::SetGoal {
                        slot: 0,
                        x: SLICE_PLAYER_SPAWN[0],
                        z: SLICE_PLAYER_SPAWN[2],
                        flags: 1,
                    },
                    scene,
                    aosoa,
                );
            }

            // Register 4 high-priority acoustic reveal beacons behind Door D (`+-37 deg` cone)
            let assets = [
                SFX_ASSET_CHAMBER_HUM,
                SFX_ASSET_PILLAR_BEACON,
                SFX_ASSET_PILLAR_BEACON,
                SFX_ASSET_ARENA_DRONE,
            ];
            for (i, &pos) in SLICE_REVEAL_EMITTER_POS.iter().enumerate() {
                let bus = if i < 2 {
                    AUDIO_BUS_AMBIENCE
                } else {
                    AUDIO_BUS_COMBAT
                };
                acoustics.register_voice(
                    SLICE_REVEAL_VOICE_TOKENS[i],
                    assets[i],
                    bus,
                    5,
                    u32::MAX,
                    pos,
                    0.85,
                    AUDIO_PITCH_Q4_12_ONE,
                    0,
                    0,
                    0,
                    physics,
                    listener_pos,
                    outbox,
                );
            }

            let state_hash =
                compute_slice_state_hash(&director, &player, &enemies, &bullets, aosoa);
            Box::new(Self {
                difficulty,
                seed,
                player,
                weapon,
                bullets,
                enemies,
                director,
                state_hash,
            })
        }

        pub fn set_seed(&mut self, seed: u32) {
            self.seed = seed;
            self.weapon = SliceWeapon::new(seed);
        }

        pub fn publish(
            &self,
            aosoa: &AoSoAWorld,
            out_hdr: &mut SliceStateHeader,
            out_ui: &mut GameUiStateBuffer,
        ) {
            let _ = aosoa;
            publish_slice_state(
                &self.director,
                &self.player,
                &self.enemies,
                &self.bullets,
                self.weapon.pulse_cd_ticks,
                out_hdr,
                out_ui,
            );
        }

        #[allow(clippy::too_many_arguments)]
        pub fn step_tick<B: PhysicsBackend>(
            &mut self,
            dt: f32,
            input: &InputFrameState,
            pressed_edges: u64,
            yaw_rad: f32,
            pitch_rad: f32,
            substep_index: u32,
            frame_epoch: u32,
            aosoa: &mut AoSoAWorld,
            arena: &mut FrameBumpArena,
            physics: &mut B,
            acoustics: &mut AcousticScheduler,
            mut nav: Option<&mut NavWorld>,
            mut ai: Option<&mut AiWorld>,
            ai_budget: AiBudgetConfig,
            outbox: &mut [AudioCommandPacket; AUDIO_WASM_INBOX_CAPACITY],
            mut events: Option<&mut GameEventBuffer>,
            debug_draw: Option<&mut DebugDrawBuffer>,
            out_hdr: &mut SliceStateHeader,
            out_ui: &mut GameUiStateBuffer,
        ) {
            if self.director.phase == gerry_abi::SLICE_PHASE_WIN
                || self.director.phase == gerry_abi::SLICE_PHASE_LOSE
            {
                self.publish(aosoa, out_hdr, out_ui);
                return;
            }
            // 1. Player movement & dash i-frames against enabled StaticScene via Rapier KCC
            self.player
                .step(dt, input, pressed_edges, yaw_rad, pitch_rad, physics);
            let inv_dt = if dt > 1.0e-6 { 1.0 / dt } else { 60.0 };
            let player_vel = [
                (self.player.pos[0] - self.player.prev_pos[0]) * inv_dt,
                (self.player.pos[1] - self.player.prev_pos[1]) * inv_dt,
                (self.player.pos[2] - self.player.prev_pos[2]) * inv_dt,
            ];
            aosoa.teleport_entity(
                SLICE_PLAYER_ENTITY_ID,
                [
                    self.player.pos[0],
                    (self.player.pos[1] - PLAYER_EYE_HEIGHT_M + 0.4).max(0.1),
                    self.player.pos[2],
                ],
                [0.0, 0.0, 0.0, 1.0],
                false,
            );
            aosoa.set_entity_velocity(SLICE_PLAYER_ENTITY_ID, player_vel);

            // 2. Player weapons (fast raycast_closest + NoiseEvent + 6m Pulse bullet cancel)
            let boss_vuln = self.enemies.boss.vulnerable;
            let (_cancelled, shot_fired, kill_score) = self.weapon.step(
                input.buttons_held,
                pressed_edges,
                self.player.pos,
                yaw_rad,
                pitch_rad,
                physics.static_scene(),
                aosoa,
                &mut self.bullets,
                &mut self.enemies,
                ai.as_deref_mut(),
                events.as_deref_mut(),
                self.director.door_open,
                boss_vuln,
                self.director.tick,
            );
            if kill_score > 0 {
                self.director.score += kill_score;
                self.director.kills += 1;
            }
            if shot_fired {
                acoustics.register_voice(
                    200 + ((self.director.tick & 7) as u16),
                    SFX_ASSET_PROJECTILE_FIRE,
                    AUDIO_BUS_COMBAT,
                    4,
                    u32::MAX,
                    self.player.pos,
                    0.7,
                    AUDIO_PITCH_Q4_12_ONE,
                    30,
                    128,
                    self.director.tick,
                    physics,
                    Vec3::from_array(self.player.pos),
                    outbox,
                );
            }

            // 3. Director timeline + 50-tick door slide + group toggle + mark_all_dirty()
            self.director.step(
                self.player.pos,
                self.player.hp,
                &mut self.enemies,
                aosoa,
                physics,
                acoustics,
                nav.as_deref_mut(),
                ai.as_deref_mut(),
                events.as_deref_mut(),
            );
            if self.director.door_open && self.director.tick.is_multiple_of(10) {
                if let Some(n) = nav.as_deref_mut() {
                    let sc = physics.static_scene_mut();
                    n.apply_command(
                        NavCommand::SetGoal {
                            slot: 0,
                            x: self.player.pos[0],
                            z: self.player.pos[2],
                            flags: 1,
                        },
                        sc,
                        aosoa,
                    );
                }
            }

            // 4. NavWorld & AiWorld step (tracking player focus + AiBudgetConfig ceilings)
            if let Some(n) = nav.as_deref_mut() {
                let focus_2d = [self.player.pos[0], self.player.pos[2]];
                n.set_avoid_focus(focus_2d);
                n.step_tick_with_budget(
                    physics.static_scene_mut(),
                    aosoa,
                    arena,
                    self.director.tick,
                    dt,
                    substep_index == 0,
                    Some(focus_2d),
                    ai_budget.nav_slice_cells,
                    ai_budget.avoid_max_near,
                    ai_budget.avoid_k_cand,
                );
            }
            if let Some(ai_w) = ai.as_deref_mut() {
                ai_w.auto_integrate_positions = false;
                ai_w.step_tick(
                    physics.static_scene(),
                    nav.as_deref_mut(),
                    aosoa,
                    arena,
                    None,
                    events.as_deref_mut(),
                    debug_draw,
                    self.player.pos,
                    dt,
                    self.director.tick,
                    frame_epoch,
                );
            }

            // 5. Enemies AI (AiWorld Context+ORCA / sample_flow_smooth + LOS Turrets + Warden FSM)
            let esum = self.enemies.step(
                dt,
                self.director.tick,
                self.player.pos,
                player_vel,
                self.director.door_open,
                physics.static_scene(),
                nav.as_deref(),
                ai.as_deref_mut(),
                aosoa,
                &mut self.bullets,
            );
            if esum.melee_damage > 0.0 && self.player.try_take_damage(esum.melee_damage) {
                push_game_event_opt(
                    events.as_deref_mut(),
                    GameEvent {
                        kind: GAME_EVENT_SLICE_PLAYER_HIT,
                        flags: 1,
                        aux16: 0,
                        a: self.player.hp as u32,
                        b: 0,
                        pos: self.player.pos,
                        magnitude: esum.melee_damage,
                        tick: self.director.tick,
                    },
                );
            }
            if esum.pickup_healed > 0.0 {
                self.player.hp = (self.player.hp + esum.pickup_healed).min(self.player.hp_max);
                push_game_event_opt(
                    events.as_deref_mut(),
                    GameEvent {
                        kind: GAME_EVENT_SLICE_PICKUP,
                        flags: 0,
                        aux16: 0,
                        a: self.player.hp as u32,
                        b: 0,
                        pos: self.player.pos,
                        magnitude: esum.pickup_healed,
                        tick: self.director.tick,
                    },
                );
            }

            // 6. Tier-B 4-wide Strict IEEE Bullets + Solid Grid / Closed Door + movemask4 Player Hit
            let bsum = self.bullets.step(
                dt,
                aosoa,
                physics.static_scene(),
                !self.director.door_open,
                self.player.pos,
            );
            if bsum.player_hits > 0 && self.player.try_take_damage(10.0) {
                push_game_event_opt(
                    events.as_deref_mut(),
                    GameEvent {
                        kind: GAME_EVENT_SLICE_PLAYER_HIT,
                        flags: 0,
                        aux16: 0,
                        a: self.player.hp as u32,
                        b: bsum.player_hits,
                        pos: bsum.player_hit_pos,
                        magnitude: 10.0,
                        tick: self.director.tick,
                    },
                );
            }

            // Periodic caption beacon cue during breach / boss phase
            if self.director.tick == 50 {
                push_game_event_opt(
                    events,
                    GameEvent {
                        kind: GAME_EVENT_SLICE_SOUND_CAPTION,
                        flags: 0,
                        aux16: 1,
                        a: 0,
                        b: 0,
                        pos: self.player.pos,
                        magnitude: 1.0,
                        tick: self.director.tick,
                    },
                );
            }

            // 7. Publish snapshot & update deterministic state hash
            let mut sh = compute_slice_state_hash(
                &self.director,
                &self.player,
                &self.enemies,
                &self.bullets,
                aosoa,
            );
            if let Some(ai_w) = ai.as_deref() {
                sh ^= ai_w
                    .compute_state_hash()
                    .wrapping_mul(0x9E37_79B9_7F4A_7C15);
            }
            self.state_hash = sh;
            self.publish(aosoa, out_hdr, out_ui);
        }
    }
}

#[cfg(feature = "vertical-slice")]
pub use inner::{SliceWorld, SLICE_REVEAL_VOICE_TOKENS};

/// Minimal zero-byte stub when compiling without `vertical-slice`.
#[cfg(not(feature = "vertical-slice"))]
pub struct SliceWorld;
