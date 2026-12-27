use core::mem::{align_of, offset_of, size_of};
use gerry_abi::*;

pub fn generate_ts() -> String {
    let rec_size = size_of::<RenderAnimRecord>();
    let rec_align = align_of::<RenderAnimRecord>();
    let off_ar_a = offset_of!(RenderAnimRecord, clip_phase_a);
    let off_ar_b = offset_of!(RenderAnimRecord, clip_blend_b);
    let off_ar_var = offset_of!(RenderAnimRecord, variation);
    let off_ar_fx = offset_of!(RenderAnimRecord, fx);

    let hdr_size = size_of::<RenderAnimHeader>();
    let hdr_align = align_of::<RenderAnimHeader>();
    let off_ah_magic = offset_of!(RenderAnimHeader, magic);
    let off_ah_flags = offset_of!(RenderAnimHeader, flags);
    let off_ah_buf = offset_of!(RenderAnimHeader, anim_buf_byte_offset);
    let off_ah_first = offset_of!(RenderAnimHeader, anim_first_instance);
    let off_ah_cnt = offset_of!(RenderAnimHeader, anim_instance_count);
    let off_ah_hash = offset_of!(RenderAnimHeader, clip_table_hash);
    let off_ah_hero_off = offset_of!(RenderAnimHeader, hero_table_byte_offset);
    let off_ah_hero_cnt = offset_of!(RenderAnimHeader, hero_count);

    let hrec_size = size_of::<RenderHeroRecord>();
    let hrec_align = align_of::<RenderHeroRecord>();
    let off_hr_pos = offset_of!(RenderHeroRecord, pos_scale);
    let off_hr_rot = offset_of!(RenderHeroRecord, rot_quat);
    let off_hr_anim = offset_of!(RenderHeroRecord, anim);
    let off_hr_eid = offset_of!(RenderHeroRecord, entity_id);
    let off_hr_arch = offset_of!(RenderHeroRecord, archetype_id);
    let off_hr_flags = offset_of!(RenderHeroRecord, flags);

    let htbl_size = size_of::<RenderHeroTable>();
    let htbl_align = align_of::<RenderHeroTable>();
    let off_ht_magic = offset_of!(RenderHeroTable, magic);
    let off_ht_cnt = offset_of!(RenderHeroTable, count);
    let off_ht_max = offset_of!(RenderHeroTable, max_heroes);
    let off_ht_heroes = offset_of!(RenderHeroTable, heroes);

    format!(
        r#"
// ============================================================================
// 6. CROWD VAT & HERO SKINNING ANIMATION ABI (`RenderAnimRecord`, `RenderAnimHeader`, `RenderHeroTable`)
// ============================================================================
export const RENDER_ANIM_MAGIC = 0x{RENDER_ANIM_MAGIC:08x} as const;
export const RENDER_HERO_TABLE_MAGIC = 0x{RENDER_HERO_TABLE_MAGIC:08x} as const;
export const RENDER_ANIM_RECORD_FLOATS = {RENDER_ANIM_RECORD_FLOATS} as const;
export const RENDER_ANIM_MAX_INSTANCES = {RENDER_ANIM_MAX_INSTANCES} as const;
export const RENDER_HERO_MAX_COUNT = {RENDER_HERO_MAX_COUNT} as const;

export const RENDER_ANIM_RECORD_BYTES = {rec_size} as const;
export const RENDER_ANIM_RECORD_ALIGN = {rec_align} as const;
export const RENDER_ANIM_RECORD_BYTE_OFFSETS = {{
  clipPhaseA: {off_ar_a},
  clipBlendB: {off_ar_b},
  variation: {off_ar_var},
  fx: {off_ar_fx},
}} as const;

export const RENDER_ANIM_HEADER_BYTES = {hdr_size} as const;
export const RENDER_ANIM_HEADER_ALIGN = {hdr_align} as const;
export const RENDER_ANIM_HEADER_BYTE_OFFSETS = {{
  magic: {off_ah_magic},
  flags: {off_ah_flags},
  animBufByteOffset: {off_ah_buf},
  animFirstInstance: {off_ah_first},
  animInstanceCount: {off_ah_cnt},
  clipTableHash: {off_ah_hash},
  heroTableByteOffset: {off_ah_hero_off},
  heroCount: {off_ah_hero_cnt},
}} as const;

export const RENDER_HERO_RECORD_BYTES = {hrec_size} as const;
export const RENDER_HERO_RECORD_ALIGN = {hrec_align} as const;
export const RENDER_HERO_RECORD_BYTE_OFFSETS = {{
  posScale: {off_hr_pos},
  rotQuat: {off_hr_rot},
  anim: {off_hr_anim},
  entityId: {off_hr_eid},
  archetypeId: {off_hr_arch},
  flags: {off_hr_flags},
}} as const;

export const RENDER_HERO_TABLE_BYTES = {htbl_size} as const;
export const RENDER_HERO_TABLE_ALIGN = {htbl_align} as const;
export const RENDER_HERO_TABLE_BYTE_OFFSETS = {{
  magic: {off_ht_magic},
  count: {off_ht_cnt},
  maxHeroes: {off_ht_max},
  heroes: {off_ht_heroes},
}} as const;
"#
    )
}
