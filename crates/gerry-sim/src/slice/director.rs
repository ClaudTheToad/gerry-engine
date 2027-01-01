//! Vertical Slice 3:00 Director Timeline + 1:10 Door Failsafe + 50-Tick Slide + Win/Lose/Overrun.

use super::enemies::{SliceEnemies, SLICE_FACTION_PLAYER, SLICE_PLAYER_ENTITY_ID};
use super::level::{
    SLICE_BOSS_DAIS_POS, SLICE_DOOR_CENTER, SLICE_DOOR_GROUP_ID, SLICE_DOOR_SLIDE_TICKS,
};
use crate::acoustics::AcousticScheduler;
use crate::ai::AiWorld;
use crate::anim::push_game_event_opt;
use crate::aosoa::AoSoAWorld;
use crate::nav::NavWorld;
use crate::physics::PhysicsBackend;
use crate::static_scene::StaticScene;
use gerry_abi::{
    GameEvent, GameEventBuffer, GAME_EVENT_SLICE_DOOR_OPEN, GAME_EVENT_SLICE_LOSE,
    GAME_EVENT_SLICE_PHASE_CHANGE, GAME_EVENT_SLICE_WIN, SLICE_PHASE_BOSS_WARDEN,
    SLICE_PHASE_CORRIDOR, SLICE_PHASE_DOOR_BREACH, SLICE_PHASE_LOSE, SLICE_PHASE_TUTORIAL,
    SLICE_PHASE_WAVE1_CURTAIN, SLICE_PHASE_WAVE2_RUSH, SLICE_PHASE_WIN,
};

pub const SLICE_DOOR_VISUAL_ENTITY_ID: u32 = 96;
pub const SLICE_BUCKET_DOOR: u8 = 25;

pub const TICK_CORRIDOR_MIN: u32 = 1200; // 0:20
pub const TICK_DOOR_FAILSAFE: u32 = 4200; // 1:10
pub const TICK_WAVE2_START: u32 = 5700; // 1:35
pub const TICK_BOSS_START: u32 = 8100; // 2:15
pub const TICK_OVERRUN_LIMIT: u32 = 14400; // 4:00 OVERRUN

#[derive(Copy, Clone, Debug)]
pub struct SliceDirector {
    pub tick: u32,
    pub phase: u32,
    pub wave: u32,
    pub door_progress: f32,
    pub door_opening: bool,
    pub door_open: bool,
    pub breach_requested: bool,
    pub score: u32,
    pub kills: u32,
}

impl SliceDirector {
    pub fn new(aosoa: &mut AoSoAWorld) -> Self {
        aosoa.spawn_entity_at(
            SLICE_DOOR_VISUAL_ENTITY_ID,
            SLICE_DOOR_CENTER,
            [0.0, 0.0, 0.0, 1.0],
            1.0,
            2.2,
            [0.0; 3],
            0.0,
            SLICE_BUCKET_DOOR,
            true,
        );
        Self {
            tick: 0,
            phase: SLICE_PHASE_TUTORIAL,
            wave: 0,
            door_progress: 0.0,
            door_opening: false,
            door_open: false,
            breach_requested: false,
            score: 0,
            kills: 0,
        }
    }

    fn set_phase(&mut self, next: u32, events: Option<&mut GameEventBuffer>) {
        if self.phase != next {
            let prev = self.phase;
            self.phase = next;
            push_game_event_opt(
                events,
                GameEvent {
                    kind: GAME_EVENT_SLICE_PHASE_CHANGE,
                    flags: 0,
                    aux16: prev as u16,
                    a: next,
                    b: prev,
                    pos: [0.0; 3],
                    magnitude: 0.0,
                    tick: self.tick,
                },
            );
        }
    }

    pub fn request_breach(&mut self) {
        self.breach_requested = true;
    }

    #[allow(clippy::too_many_arguments)]
    pub fn step<B: PhysicsBackend>(
        &mut self,
        player_pos: [f32; 3],
        player_hp: f32,
        enemies: &mut SliceEnemies,
        aosoa: &mut AoSoAWorld,
        physics: &mut B,
        acoustics: &mut AcousticScheduler,
        mut nav: Option<&mut NavWorld>,
        mut ai: Option<&mut AiWorld>,
        mut events: Option<&mut GameEventBuffer>,
    ) {
        self.tick = self.tick.wrapping_add(1);

        if self.phase == SLICE_PHASE_WIN || self.phase == SLICE_PHASE_LOSE {
            return;
        }

        if player_hp <= 0.0 || self.tick >= TICK_OVERRUN_LIMIT {
            self.set_phase(SLICE_PHASE_LOSE, events.as_deref_mut());
            push_game_event_opt(
                events,
                GameEvent {
                    kind: GAME_EVENT_SLICE_LOSE,
                    flags: if player_hp <= 0.0 { 0 } else { 1 },
                    aux16: 0,
                    a: self.score,
                    b: self.tick,
                    pos: player_pos,
                    magnitude: 0.0,
                    tick: self.tick,
                },
            );
            return;
        }

        if !enemies.boss.alive {
            self.set_phase(SLICE_PHASE_WIN, events.as_deref_mut());
            push_game_event_opt(
                events,
                GameEvent {
                    kind: GAME_EVENT_SLICE_WIN,
                    flags: 0,
                    aux16: 0,
                    a: self.score,
                    b: self.kills,
                    pos: player_pos,
                    magnitude: 0.0,
                    tick: self.tick,
                },
            );
            return;
        }

        // Advance active 50-tick door slide whenever opening
        if self.door_opening && !self.door_open {
            self.door_progress =
                (self.door_progress + (1.0 / (SLICE_DOOR_SLIDE_TICKS as f32))).min(1.0);
            let door_y = SLICE_DOOR_CENTER[1] + self.door_progress * 3.6;
            aosoa.teleport_entity(
                SLICE_DOOR_VISUAL_ENTITY_ID,
                [SLICE_DOOR_CENTER[0], door_y, SLICE_DOOR_CENTER[2]],
                [0.0, 0.0, 0.0, 1.0],
                true,
            );

            if self.door_progress >= 1.0 {
                self.door_open = true;
                self.door_opening = false;
                physics.set_static_group_enabled(SLICE_DOOR_GROUP_ID, false, 0);
                acoustics.mark_all_dirty();
                if let Some(n) = nav.as_deref_mut() {
                    let scene_clone: &mut StaticScene = physics.static_scene_mut();
                    n.on_group_set(scene_clone);
                }
                push_game_event_opt(
                    events.as_deref_mut(),
                    GameEvent {
                        kind: GAME_EVENT_SLICE_DOOR_OPEN,
                        flags: 1,
                        aux16: SLICE_DOOR_GROUP_ID,
                        a: self.tick,
                        b: 0,
                        pos: SLICE_DOOR_CENTER,
                        magnitude: 1.0,
                        tick: self.tick,
                    },
                );
                self.wave = 1;
                enemies.spawn_wave1(aosoa, ai.as_deref_mut(), nav.as_deref_mut());
                if let Some(ai_w) = ai.as_deref_mut() {
                    ai_w.emit_noise(
                        SLICE_PLAYER_ENTITY_ID,
                        SLICE_FACTION_PLAYER,
                        SLICE_DOOR_CENTER,
                        60.0,
                        3,
                        self.tick,
                        None,
                        aosoa,
                    );
                }
                self.set_phase(SLICE_PHASE_WAVE1_CURTAIN, events.as_deref_mut());
                return;
            }
        }

        match self.phase {
            SLICE_PHASE_TUTORIAL => {
                let in_corridor = player_pos[0] >= -4.2 && player_pos[2] <= 24.0;
                if enemies.dummies_alive() == 0 || in_corridor || self.tick >= TICK_CORRIDOR_MIN {
                    self.set_phase(SLICE_PHASE_CORRIDOR, events.as_deref_mut());
                }
                if self.breach_requested {
                    self.door_opening = true;
                    self.set_phase(SLICE_PHASE_DOOR_BREACH, events.as_deref_mut());
                }
            }
            SLICE_PHASE_CORRIDOR => {
                let near_door = player_pos[0] >= -2.5 && player_pos[2] <= 4.0;
                if self.breach_requested || near_door || self.tick >= TICK_DOOR_FAILSAFE {
                    self.door_opening = true;
                    self.set_phase(SLICE_PHASE_DOOR_BREACH, events.as_deref_mut());
                }
            }
            SLICE_PHASE_DOOR_BREACH => {
                // Handled by `self.door_opening` progress block above.
            }
            SLICE_PHASE_WAVE1_CURTAIN => {
                if enemies.wave1_alive() == 0 || self.tick >= TICK_WAVE2_START {
                    self.wave = 2;
                    enemies.spawn_wave2(aosoa, ai.as_deref_mut(), nav);
                    if let Some(ai_w) = ai.as_deref_mut() {
                        ai_w.emit_noise(
                            SLICE_PLAYER_ENTITY_ID,
                            SLICE_FACTION_PLAYER,
                            SLICE_BOSS_DAIS_POS,
                            60.0,
                            3,
                            self.tick,
                            None,
                            aosoa,
                        );
                    }
                    self.set_phase(SLICE_PHASE_WAVE2_RUSH, events.as_deref_mut());
                }
            }
            SLICE_PHASE_WAVE2_RUSH => {
                let all_turrets_dead = enemies.turrets.iter().all(|t| !t.alive);
                let husks_dead = enemies.husks.iter().all(|h| !h.alive);
                if (all_turrets_dead && husks_dead) || self.tick >= TICK_BOSS_START {
                    self.wave = 3;
                    enemies.activate_boss(aosoa, ai.as_deref_mut());
                    self.set_phase(SLICE_PHASE_BOSS_WARDEN, events);
                }
            }
            SLICE_PHASE_BOSS_WARDEN => {
                enemies.activate_boss(aosoa, ai);
            }
            _ => {}
        }
    }
}
