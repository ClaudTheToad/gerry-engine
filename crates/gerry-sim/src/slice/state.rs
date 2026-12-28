//! Vertical Slice Snapshot Publication (`SliceStateHeader`, `GameUiStateBuffer`) & Deterministic State Hash.

use super::bullets::SliceBullets;
use super::director::SliceDirector;
use super::enemies::SliceEnemies;
use super::player::SlicePlayer;
use crate::aosoa::AoSoAWorld;
use gerry_abi::{
    GameUiStateBuffer, SliceStateHeader, SLICE_FLAG_BOSS_ENRAGED, SLICE_FLAG_BOSS_VULNERABLE,
    SLICE_FLAG_DOOR_OPEN, SLICE_FLAG_DOOR_OPENING, SLICE_FLAG_PLAYER_INVULN, SLICE_STATE_MAGIC,
};

const FNV64_OFFSET: u64 = 0xCBF2_9CE4_8422_2325;
const FNV64_PRIME: u64 = 0x0100_0000_01B3;

#[inline(always)]
fn fnv_mix_u32(h: &mut u64, v: u32) {
    *h ^= v as u64;
    *h = h.wrapping_mul(FNV64_PRIME);
}

#[inline(always)]
fn fnv_mix_f32(h: &mut u64, v: f32) {
    fnv_mix_u32(h, v.to_bits());
}

/// Computes an exact 64-bit FNV-1a replay checksum across player, door, enemies, and live bullets.
pub fn compute_slice_state_hash(
    director: &SliceDirector,
    player: &SlicePlayer,
    enemies: &SliceEnemies,
    bullets: &SliceBullets,
    aosoa: &AoSoAWorld,
) -> u64 {
    let mut h = FNV64_OFFSET;
    fnv_mix_u32(&mut h, director.tick);
    fnv_mix_u32(&mut h, director.phase);
    fnv_mix_u32(&mut h, director.wave);
    fnv_mix_u32(&mut h, director.score);
    fnv_mix_u32(&mut h, director.kills);
    fnv_mix_f32(&mut h, director.door_progress);
    fnv_mix_u32(&mut h, u32::from(director.door_open));

    for c in player.pos {
        fnv_mix_f32(&mut h, c);
    }
    fnv_mix_f32(&mut h, player.hp);
    fnv_mix_u32(&mut h, player.invuln_ticks);
    fnv_mix_u32(&mut h, player.dash_ticks);

    fnv_mix_f32(&mut h, enemies.boss.hp);
    fnv_mix_u32(&mut h, enemies.boss.fsm_state as u32);
    fnv_mix_u32(&mut h, enemies.boss.active_ticks);
    fnv_mix_u32(&mut h, bullets.alive_count);
    fnv_mix_u32(&mut h, bullets.total_spawned);

    for d in &enemies.dummies {
        fnv_mix_f32(&mut h, d.hp);
    }
    for tr in &enemies.turrets {
        fnv_mix_f32(&mut h, tr.hp);
        fnv_mix_f32(&mut h, tr.angle_rad);
    }
    for hk in &enemies.husks {
        if hk.alive {
            fnv_mix_f32(&mut h, hk.pos[0]);
            fnv_mix_f32(&mut h, hk.pos[2]);
            fnv_mix_f32(&mut h, hk.hp);
        }
    }

    aosoa.mask_tier_b_bullets.for_each_entity(|eid| {
        let p = aosoa.entity_position(eid);
        fnv_mix_f32(&mut h, p[0]);
        fnv_mix_f32(&mut h, p[2]);
    });

    h
}

/// Populates [`SliceStateHeader`] (`sim_slice_state_ptr()`) and default HUD slots in [`GameUiStateBuffer`].
pub fn publish_slice_state(
    director: &SliceDirector,
    player: &SlicePlayer,
    enemies: &SliceEnemies,
    bullets: &SliceBullets,
    pulse_cd_ticks: u32,
    out_header: &mut SliceStateHeader,
    out_ui: &mut GameUiStateBuffer,
) {
    let mut flags = 0u32;
    if director.door_open {
        flags |= SLICE_FLAG_DOOR_OPEN;
    }
    if director.door_opening {
        flags |= SLICE_FLAG_DOOR_OPENING;
    }
    if player.is_invulnerable() {
        flags |= SLICE_FLAG_PLAYER_INVULN;
    }
    if enemies.boss.active && enemies.boss.alive && enemies.boss.vulnerable {
        flags |= SLICE_FLAG_BOSS_VULNERABLE;
    }
    if enemies.boss.active && enemies.boss.alive && enemies.boss.enraged {
        flags |= SLICE_FLAG_BOSS_ENRAGED;
    }

    let enemies_alive = enemies.total_combat_enemies_alive();
    let pulse_cd_s = (pulse_cd_ticks as f32) * (1.0 / 60.0);
    let dash_cd_s = (player.dash_cd_ticks as f32) * (1.0 / 60.0);

    *out_header = SliceStateHeader {
        magic: SLICE_STATE_MAGIC,
        tick: director.tick,
        phase: director.phase,
        hp: player.hp,
        hp_max: player.hp_max,
        score: director.score,
        kills: director.kills,
        bullets_alive: bullets.alive_count,
        wave: director.wave,
        boss_hp: enemies.boss.hp,
        boss_hp_max: enemies.boss.hp_max,
        pulse_cd_s,
        dash_cd_s,
        door_progress: director.door_progress,
        flags,
        enemies_alive,
    };

    out_ui.slots[0] = player.hp;
    out_ui.slots[1] = player.hp_max;
    out_ui.slots[2] = director.score as f32;
    out_ui.slots[3] = director.kills as f32;
    out_ui.slots[4] = bullets.alive_count as f32;
    out_ui.slots[5] = director.phase as f32;
    out_ui.slots[6] = enemies.boss.hp;
    out_ui.slots[7] = enemies.boss.hp_max;
    out_ui.slots[8] = pulse_cd_s;
    out_ui.slots[9] = dash_cd_s;
    out_ui.slots[10] = director.door_progress;
    out_ui.slots[11] = enemies_alive as f32;
    out_ui.slots[12] = director.wave as f32;
    out_ui.slots[13] = director.tick as f32;
}
