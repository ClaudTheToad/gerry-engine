use core::mem::{align_of, offset_of, size_of};
use gerry_abi::*;

pub fn generate_ts() -> String {
    let hdr_size = size_of::<SliceStateHeader>();
    let hdr_align = align_of::<SliceStateHeader>();
    let off_magic = offset_of!(SliceStateHeader, magic);
    let off_tick = offset_of!(SliceStateHeader, tick);
    let off_phase = offset_of!(SliceStateHeader, phase);
    let off_hp = offset_of!(SliceStateHeader, hp);
    let off_hp_max = offset_of!(SliceStateHeader, hp_max);
    let off_score = offset_of!(SliceStateHeader, score);
    let off_kills = offset_of!(SliceStateHeader, kills);
    let off_bullets = offset_of!(SliceStateHeader, bullets_alive);
    let off_wave = offset_of!(SliceStateHeader, wave);
    let off_boss_hp = offset_of!(SliceStateHeader, boss_hp);
    let off_boss_hp_max = offset_of!(SliceStateHeader, boss_hp_max);
    let off_pulse_cd = offset_of!(SliceStateHeader, pulse_cd_s);
    let off_dash_cd = offset_of!(SliceStateHeader, dash_cd_s);
    let off_door_prog = offset_of!(SliceStateHeader, door_progress);
    let off_flags = offset_of!(SliceStateHeader, flags);
    let off_enemies = offset_of!(SliceStateHeader, enemies_alive);

    format!(
        r#"
// ============================================================================
// 8. VERTICAL SLICE STATE ABI (`SliceStateHeader`)
// ============================================================================
export const SLICE_STATE_MAGIC = 0x{SLICE_STATE_MAGIC:08x} as const;

export const SlicePhase = {{
  Tutorial: {SLICE_PHASE_TUTORIAL},
  Corridor: {SLICE_PHASE_CORRIDOR},
  DoorBreach: {SLICE_PHASE_DOOR_BREACH},
  Wave1Curtain: {SLICE_PHASE_WAVE1_CURTAIN},
  Wave2Rush: {SLICE_PHASE_WAVE2_RUSH},
  BossWarden: {SLICE_PHASE_BOSS_WARDEN},
  Win: {SLICE_PHASE_WIN},
  Lose: {SLICE_PHASE_LOSE},
}} as const;

export const SLICE_FLAG_DOOR_OPEN = 0x{SLICE_FLAG_DOOR_OPEN:08x} as const;
export const SLICE_FLAG_DOOR_OPENING = 0x{SLICE_FLAG_DOOR_OPENING:08x} as const;
export const SLICE_FLAG_PLAYER_INVULN = 0x{SLICE_FLAG_PLAYER_INVULN:08x} as const;
export const SLICE_FLAG_BOSS_VULNERABLE = 0x{SLICE_FLAG_BOSS_VULNERABLE:08x} as const;
export const SLICE_FLAG_BOSS_ENRAGED = 0x{SLICE_FLAG_BOSS_ENRAGED:08x} as const;

export const SLICE_STATE_HEADER_BYTES = {hdr_size} as const;
export const SLICE_STATE_HEADER_ALIGN = {hdr_align} as const;
export const SLICE_STATE_HEADER_BYTE_OFFSETS = {{
  magic: {off_magic},
  tick: {off_tick},
  phase: {off_phase},
  hp: {off_hp},
  hpMax: {off_hp_max},
  score: {off_score},
  kills: {off_kills},
  bulletsAlive: {off_bullets},
  wave: {off_wave},
  bossHp: {off_boss_hp},
  bossHpMax: {off_boss_hp_max},
  pulseCdS: {off_pulse_cd},
  dashCdS: {off_dash_cd},
  doorProgress: {off_door_prog},
  flags: {off_flags},
  enemiesAlive: {off_enemies},
}} as const;
"#
    )
}
