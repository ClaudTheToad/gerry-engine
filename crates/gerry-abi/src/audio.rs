//! Audio Boundary ABI: Cache-Padded `AudioSpscRingBuffer` (`66,048 B`),
//! Mode B Transferable `AudioTransferBatchBuffer` (`4,224 B`), and `AudioCommandPacket` (`32 B`).
//!
//! Per *The Rustonomicon* §2.3, wire packets store raw `u8` opcode/flag bytes rather than
//! `#[repr(u8)]` Rust `enum`s to eliminate invalid-discriminant Undefined Behavior across
//! `SharedArrayBuffer`, and model dual-use bytes `8..32` via an aligned `#[repr(C)] union`.

use bytemuck::{Pod, Zeroable};
use core::sync::atomic::{AtomicU32, Ordering};

/// Audio DSP ABI major version (`v0.4` => `4`).
pub const DSP_ABI_VERSION_MAJOR: u32 = 4;
/// Audio DSP ABI minor version (`v0.4.0` => `0`).
pub const DSP_ABI_VERSION_MINOR: u32 = 0;
/// Packed Audio DSP ABI version `(major << 16) | minor` (`0x0004_0000`).
pub const DSP_ABI_VERSION: u32 = (DSP_ABI_VERSION_MAJOR << 16) | DSP_ABI_VERSION_MINOR;

/// Q2.14 fixed-point `1.0` (`0 dBFS`), spanning `[0.0..3.999939]` (up to `+12 dB`).
pub const AUDIO_GAIN_Q2_14_ONE: u16 = 16_384;
/// Q4.12 fixed-point `1.0x` pitch multiplier (`0.42`-cent resolution around unity).
pub const AUDIO_PITCH_Q4_12_ONE: u16 = 4_096;

/// Magic identifier `"AUD1"` (`0x4155_4431`) stored in `SpscProducerLine` and `AudioTransferBatchHeader`.
pub const AUDIO_SPSC_MAGIC: u32 = 0x4155_4431;

/// Power-of-two slot count in `AudioSpscRingBuffer` (`2048` packets = `65,536 B` payload).
pub const AUDIO_SPSC_CAPACITY: usize = 2048;

/// Bitmask for wrapping `head` and `tail` indices (`AUDIO_SPSC_CAPACITY - 1 = 0x07FF`).
pub const AUDIO_SPSC_MASK: u32 = 2047;

/// Lock-free voice-ended ring capacity in `AudioTelemetryLine` / `AudioTransferBatchHeader` (`32` `u16` voice IDs).
pub const AUDIO_VOICE_ENDED_RING_CAPACITY: usize = 32;

/// Bitmask for wrapping `voice_ended_seq` into the 32-entry ring (`31`).
pub const AUDIO_VOICE_ENDED_RING_MASK: u32 = 31;

/// 4 × 128B Apple Silicon header size in bytes (`512 B`):
/// `0..128` Producer + L2 guard, `128..384` Consumer + Telemetry (`128 B`) + L2 guard, `384..512` isolated Host Control.
pub const AUDIO_SPSC_HEADER_BYTES: usize = 512;

/// Total byte size of `AudioSpscRingBuffer` (`512 + 2048 * 32 = 66,048 B`).
pub const AUDIO_SPSC_TOTAL_BYTES: usize = 66_048;

/// Number of pre-allocated ping-pong `ArrayBuffer`s in Mode B `MessagePort` fallback pool.
pub const AUDIO_TRANSFER_POOL_BUFFERS: usize = 4;

/// Maximum `AudioCommandPacket`s per Mode B transferable buffer (`128 * 32 B = 4,096 B`).
pub const AUDIO_TRANSFER_BATCH_CAPACITY: usize = 128;

/// Byte size of `AudioTransferBatchHeader` (`128 B`).
pub const AUDIO_TRANSFER_BATCH_HEADER_BYTES: usize = 128;

/// Total byte size of each Mode B transferable buffer (`128 + 128 * 32 = 4,224 B`).
pub const AUDIO_TRANSFER_BATCH_TOTAL_BYTES: usize = 4_224;

/// Static inbox capacity inside `gerry-audio-dsp.wasm` (`256 * 32 B = 8,192 B`).
pub const AUDIO_WASM_INBOX_CAPACITY: usize = 256;

/// Fixed Audio DSP Wasm linear memory size in 64 KiB pages (`1024` pages = `64.0 MiB`).
pub const AUDIO_WASM_MEMORY_PAGES: u32 = 1024;

/// Fixed Audio DSP Wasm linear memory size in bytes (`67,108,864 B`).
pub const AUDIO_WASM_MEMORY_BYTES: u32 = 67_108_864;

// Raw `u8` Audio Command Opcodes (0..=9).
pub const AUDIO_OP_NOP: u8 = 0;
pub const AUDIO_OP_SET_LISTENER_POS: u8 = 1;
pub const AUDIO_OP_SET_LISTENER_ROT: u8 = 2;
pub const AUDIO_OP_PLAY_VOICE: u8 = 3;
pub const AUDIO_OP_UPDATE_VOICE_SPATIAL: u8 = 4;
pub const AUDIO_OP_STOP_VOICE: u8 = 5;
pub const AUDIO_OP_SET_BUS_GAIN: u8 = 6;
pub const AUDIO_OP_COMMIT_ASSET: u8 = 7;
pub const AUDIO_OP_SET_PARAM: u8 = 8;
pub const AUDIO_OP_SET_VOICE_EXT: u8 = 9;

// Extended voice/reverb command flags (`AudioVoiceExtPayload::ext_flags`).
pub const AUDIO_VOICE_EXT_FLAG_START_OFFSET: u16 = 1 << 0;
pub const AUDIO_VOICE_EXT_FLAG_DOPPLER: u16 = 1 << 1;
pub const AUDIO_VOICE_EXT_FLAG_CONE: u16 = 1 << 2;
pub const AUDIO_VOICE_EXT_FLAG_REVERB_PRESET: u16 = 1 << 3;
pub const AUDIO_VOICE_EXT_FLAG_LISTENER_VEL: u16 = 1 << 4;

// Built-in FDN reverb room presets for `AUDIO_VOICE_EXT_FLAG_REVERB_PRESET`.
pub const AUDIO_REVERB_PRESET_DEFAULT: u8 = 0;
pub const AUDIO_REVERB_PRESET_SMALL_ROOM: u8 = 1;
pub const AUDIO_REVERB_PRESET_MEDIUM_HALL: u8 = 2;
pub const AUDIO_REVERB_PRESET_LARGE_CATHEDRAL: u8 = 3;
pub const AUDIO_REVERB_PRESET_OUTDOOR_SLAP: u8 = 4;

// DSP runtime capability bitflags returned by `dsp_query_caps()`.
pub const AUDIO_CAP_FDN_REVERB8: u32 = 1 << 0;
pub const AUDIO_CAP_FDN_SILENCE_FASTPATH: u32 = 1 << 1;
pub const AUDIO_CAP_GAIN_Q2_14: u32 = 1 << 2;
pub const AUDIO_CAP_PITCH_Q4_12: u32 = 1 << 3;
pub const AUDIO_CAP_VOICE_EXT: u32 = 1 << 4;
pub const AUDIO_CAP_TELEMETRY_V4: u32 = 1 << 5;
pub const AUDIO_CAP_SIMD128: u32 = 1 << 6;
pub const AUDIO_CAP_ABI_LAYOUT_HASH: u32 = 1 << 7;

// Mode B transfer batch header flags (`AudioTransferBatchHeader::flags`).
pub const AUDIO_TRANSFER_FLAG_TELEMETRY_PROBE: u32 = 1 << 0;
pub const AUDIO_TRANSFER_FLAG_REVERB_ACTIVE: u32 = 1 << 1;
pub const AUDIO_TRANSFER_ABI_MAJOR_SHIFT: u32 = 24;
pub const AUDIO_TRANSFER_ABI_MAJOR_MASK: u32 = 0xFF << AUDIO_TRANSFER_ABI_MAJOR_SHIFT;

// Runtime DSP parameter IDs for `AUDIO_OP_SET_PARAM` (`AudioParamPayload::param_id`).
pub const AUDIO_PARAM_REVERB_RT60_DC: u16 = 0;
pub const AUDIO_PARAM_REVERB_RT60_HF: u16 = 1;
pub const AUDIO_PARAM_REVERB_DAMPING: u16 = 2;
pub const AUDIO_PARAM_REVERB_RETURN_GAIN: u16 = 3;
pub const AUDIO_PARAM_REVERB_PRE_DELAY_MS: u16 = 4;
pub const AUDIO_PARAM_DUCK_DEPTH_DB: u16 = 5;
pub const AUDIO_PARAM_DUCK_ATTACK_MS: u16 = 6;
pub const AUDIO_PARAM_DUCK_RELEASE_MS: u16 = 7;
pub const AUDIO_PARAM_DUCK_CARVE_DB: u16 = 8;
pub const AUDIO_PARAM_DIST_REF_M: u16 = 9;
pub const AUDIO_PARAM_DIST_MAX_M: u16 = 10;
pub const AUDIO_PARAM_DIST_ROLLOFF: u16 = 11;
pub const AUDIO_PARAM_DIST_MODEL: u16 = 12;
/// Base parameter ID for per-bus LPF cutoff frequency in Hz (`16..=20` for buses `0..=4`).
pub const AUDIO_PARAM_BUS_LPF_HZ_BASE: u16 = 16;
pub const AUDIO_PARAM_BUS_LPF_DIALOGUE: u16 = AUDIO_PARAM_BUS_LPF_HZ_BASE;
pub const AUDIO_PARAM_BUS_LPF_CRITICAL: u16 = AUDIO_PARAM_BUS_LPF_HZ_BASE + 1;
pub const AUDIO_PARAM_BUS_LPF_COMBAT: u16 = AUDIO_PARAM_BUS_LPF_HZ_BASE + 2;
pub const AUDIO_PARAM_BUS_LPF_MUSIC: u16 = AUDIO_PARAM_BUS_LPF_HZ_BASE + 3;
pub const AUDIO_PARAM_BUS_LPF_AMBIENCE: u16 = AUDIO_PARAM_BUS_LPF_HZ_BASE + 4;

// Priority Mixing Bus IDs (`0..=4`) stored in `bus_and_flags` bits `0..2`.
/// Number of voice priority mixing buses (`0..=4`: Dialogue, Critical, Combat, Music, Ambience).
pub const AUDIO_BUS_COUNT: usize = 5;
pub const AUDIO_BUS_DIALOGUE: u8 = 0;
pub const AUDIO_BUS_CRITICAL: u8 = 1;
pub const AUDIO_BUS_COMBAT: u8 = 2;
pub const AUDIO_BUS_MUSIC: u8 = 3;
pub const AUDIO_BUS_AMBIENCE: u8 = 4;
/// Master gain control target (`5`) accepted by `AUDIO_OP_SET_BUS_GAIN` to scale all mix buses.
pub const AUDIO_BUS_MASTER: u8 = 5;

// Sample format nibbles in `AudioAssetCommitPayload::encoding_and_channels` (`bits 4..7`).
pub const AUDIO_FMT_PCM_F32: u8 = 0;
pub const AUDIO_FMT_PCM_I16: u8 = 1;
pub const AUDIO_FMT_IMA_ADPCM: u8 = 2;

// Host lifecycle flags stored atomically in `SpscHostControlLine::host_flags` (offset `384..388`).
/// `host_flags` bit 0: Browser `AudioContext` is currently suspended (autoplay gate / tab pause).
/// Written exclusively by Main Thread `AudioEngineHost` on its own 128B-isolated control line
/// (`384..512`) and polled by detached Mode A workers / AudioWorklet without false-sharing
/// Consumer's `128..384` hot write lines.
pub const AUDIO_HOST_FLAG_SUSPENDED: u32 = 1 << 0;

/// Packs `bus_id` (`0..=4` voice mix buses, or `5` = `AUDIO_BUS_MASTER` for `AUDIO_OP_SET_BUS_GAIN`),
/// `priority_tier` (`0..=5`), `looping`, and `spatial_3d` into `bus_and_flags`.
#[inline]
pub const fn pack_bus_and_flags(
    bus_id: u8,
    priority_tier: u8,
    looping: bool,
    spatial_3d: bool,
) -> u8 {
    (bus_id & 0x07)
        | ((priority_tier & 0x07) << 3)
        | (if looping { 1 << 6 } else { 0 })
        | (if spatial_3d { 1 << 7 } else { 0 })
}

#[inline]
pub const fn unpack_bus_id(bus_and_flags: u8) -> u8 {
    bus_and_flags & 0x07
}

#[inline]
pub const fn unpack_priority_tier(bus_and_flags: u8) -> u8 {
    (bus_and_flags >> 3) & 0x07
}

#[inline]
pub const fn is_flag_looping(bus_and_flags: u8) -> bool {
    (bus_and_flags & (1 << 6)) != 0
}

#[inline]
pub const fn is_flag_spatial_3d(bus_and_flags: u8) -> bool {
    (bus_and_flags & (1 << 7)) != 0
}

/// Quantizes linear gain `[0.0..4.0]` to Q2.14 (`16384 = 1.0`, `65535 = +12.04 dB`).
#[inline]
pub fn pack_gain_q2_14(gain: f32) -> u16 {
    if !gain.is_finite() || gain <= 0.0 {
        return 0;
    }
    let scaled = gain * (AUDIO_GAIN_Q2_14_ONE as f32) + 0.5;
    if scaled >= 65_535.0 {
        65_535
    } else {
        scaled as u16
    }
}

/// Unpacks Q2.14 linear gain (`16384 -> 1.0`, `65535 -> 3.999939`).
#[inline]
pub const fn unpack_gain_q2_14(raw: u16) -> f32 {
    (raw as f32) * (1.0 / (AUDIO_GAIN_Q2_14_ONE as f32))
}

/// Quantizes pitch ratio `(0.0..15.9998)` to Q4.12 (`4096 = 1.0x`, `0.42`-cent step).
/// Returns `0` only if `pitch <= 0.0`; non-finite inputs quantize to `1.0x` (`4096`).
#[inline]
pub fn pack_pitch_q4_12(pitch: f32) -> u16 {
    if !pitch.is_finite() {
        return AUDIO_PITCH_Q4_12_ONE;
    }
    if pitch <= 0.0 {
        return 0;
    }
    let scaled = pitch * (AUDIO_PITCH_Q4_12_ONE as f32) + 0.5;
    if scaled >= 65_535.0 {
        65_535
    } else {
        scaled as u16
    }
}

/// Unpacks Q4.12 pitch ratio (`4096 -> 1.0x`).
#[inline]
pub const fn unpack_pitch_q4_12(raw: u16) -> f32 {
    (raw as f32) * (1.0 / (AUDIO_PITCH_Q4_12_ONE as f32))
}

/// Arm A (`24 B`, offsets `8..32`): Spatial/voice payload for opcodes `1, 3, 4, 5, 6`.
#[repr(C)]
#[derive(Copy, Clone, Debug, PartialEq, Pod, Zeroable)]
pub struct AudioVoiceSpatialPayload {
    /// Offset `8..20`: World-space position `[x, y, z]` in meters.
    pub pos_xyz: [f32; 3],
    /// Offset `20..22`: Linear gain in Q2.14 (`16384 = 1.0`, `0..4.0` up to `+12 dB`).
    pub gain_q2_14: u16,
    /// Offset `22..24`: Pitch multiplier in Q4.12 (`4096 = 1.0x`, `0.42`-cent resolution).
    pub pitch_q4_12: u16,
    /// Offset `24..26`: Direct-path obstruction `[0..65535] -> [0.0..1.0]` (LPF `800-1500 Hz`).
    pub obstruction_unorm16: u16,
    /// Offset `26..28`: Full occlusion `[0..65535] -> [0.0..1.0]` (Direct + Reverb LPF `<= 500 Hz`).
    pub occlusion_unorm16: u16,
    /// Offset `28..30`: Auxiliary FDN reverb send `[0..65535] -> [0.0..1.0]`.
    pub reverb_send_unorm16: u16,
    /// Offset `30..32`: Micro-fade sample count (`384 = 8.0 ms` @ 48 kHz).
    pub fade_samples_u16: u16,
}

const _: () = assert!(core::mem::size_of::<AudioVoiceSpatialPayload>() == 24);
const _: () = assert!(core::mem::align_of::<AudioVoiceSpatialPayload>() == 4);

/// Arm B (`24 B`, offsets `8..32`): Listener orientation payload for opcode `2` (`SetListenerRot`).
#[repr(C)]
#[derive(Copy, Clone, Debug, PartialEq, Pod, Zeroable)]
pub struct AudioListenerRotPayload {
    /// Offset `8..24`: Normalized listener orientation quaternion `[qx, qy, qz, qw]`.
    pub quat_xyzw: [f32; 4],
    /// Offset `24..32`: Zero-filled padding.
    pub _reserved: [u16; 4],
}

const _: () = assert!(core::mem::size_of::<AudioListenerRotPayload>() == 24);
const _: () = assert!(core::mem::align_of::<AudioListenerRotPayload>() == 4);

/// Arm C (`24 B`, offsets `8..32`): Resident/streaming slab descriptor for opcode `7` (`CommitAsset`).
#[repr(C)]
#[derive(Copy, Clone, Debug, PartialEq, Eq, Pod, Zeroable)]
pub struct AudioAssetCommitPayload {
    /// Offset `8..12`: 64B-aligned byte offset inside the 64 MiB Audio Wasm sample slab.
    pub slab_byte_offset: u32,
    /// Offset `12..16`: Total decoded PCM sample frames.
    pub sample_frames: u32,
    /// Offset `16..20`: Loop start frame.
    pub loop_start_frame: u32,
    /// Offset `20..24`: Loop end frame (`0` = one-shot).
    pub loop_end_frame: u32,
    /// Offset `24..28`: Native asset sample rate in Hz (e.g. `48_000`).
    pub sample_rate_hz: u32,
    /// Offset `28..30`: `bits[0..3]=channels(1|2)`, `bits[4..7]=fmt(0=F32,1=I16,2=ADPCM)`, `bits[8..15]=stream_slot`.
    pub encoding_and_channels: u16,
    /// Offset `30..32`: Zero-filled padding.
    pub _reserved: u16,
}

const _: () = assert!(core::mem::size_of::<AudioAssetCommitPayload>() == 24);
const _: () = assert!(core::mem::align_of::<AudioAssetCommitPayload>() == 4);

/// Arm D (`24 B`, offsets `8..32`): Runtime DSP parameter update payload for opcode `8` (`SetParam`).
#[repr(C)]
#[derive(Copy, Clone, Debug, PartialEq, Pod, Zeroable)]
pub struct AudioParamPayload {
    /// Offset `8..10` (local `0..2`): Parameter identifier (`AUDIO_PARAM_*`).
    pub param_id: u16,
    /// Offset `10..12` (local `2..4`): Parameter-specific target or flags.
    pub flags: u16,
    /// Offset `12..16` (local `4..8`): Continuous floating-point target value.
    pub value_f32: f32,
    /// Offset `16..20` (local `8..12`): Smoothing time in milliseconds (`0.0` = immediate).
    pub smooth_ms: f32,
    /// Offset `20..24` (local `12..16`): Discrete `u32` parameter value (e.g., distance model enum).
    pub value_u32: u32,
    /// Offset `24..32` (local `16..24`): Zero-filled padding.
    pub _reserved: [u32; 2],
}

const _: () = assert!(core::mem::size_of::<AudioParamPayload>() == 24);
const _: () = assert!(core::mem::align_of::<AudioParamPayload>() == 4);

/// Arm E (`24 B`, offsets `8..32`): Extended voice/Doppler/cone/reverb-preset payload for opcode `9` (`SetVoiceExt`).
#[repr(C)]
#[derive(Copy, Clone, Debug, PartialEq, Eq, Pod, Zeroable)]
pub struct AudioVoiceExtPayload {
    /// Offset `8..12` (local `0..4`): Initial sample frame offset when seeking/starting a voice.
    pub start_offset_frames: u32,
    /// Offset `12..14` (local `4..6`): Feature mask (`AUDIO_VOICE_EXT_FLAG_*`).
    pub ext_flags: u16,
    /// Offset `14..15` (local `6..7`): Reverb preset ID (`AUDIO_REVERB_PRESET_*`).
    pub reverb_preset: u8,
    /// Offset `15..16` (local `7..8`): Directional outer-cone gain `[0..255] -> [0.0..1.0]`.
    pub cone_outer_gain_unorm8: u8,
    /// Offset `16..22` (local `8..14`): World velocity `[vx, vy, vz]` in `cm/s` (`±327.67 m/s`).
    pub vel_cm_s: [i16; 3],
    /// Offset `22..24` (local `14..16`): Cosine of inner cone half-angle in `snorm16`.
    pub cone_inner_cos_snorm16: i16,
    /// Offset `24..30` (local `16..22`): Normalized emitter forward axis `[dx, dy, dz]` in `snorm16`.
    pub cone_dir_snorm16: [i16; 3],
    /// Offset `30..32` (local `22..24`): Cosine of outer cone half-angle in `snorm16`.
    pub cone_outer_cos_snorm16: i16,
}

const _: () = assert!(core::mem::size_of::<AudioVoiceExtPayload>() == 24);
const _: () = assert!(core::mem::align_of::<AudioVoiceExtPayload>() == 4);

/// 24-byte aligned payload union at offset `8..32` inside `AudioCommandPacket`.
#[repr(C)]
#[derive(Copy, Clone)]
pub union AudioCommandPayload {
    pub voice: AudioVoiceSpatialPayload,
    pub rot: AudioListenerRotPayload,
    pub asset_commit: AudioAssetCommitPayload,
    pub param: AudioParamPayload,
    pub voice_ext: AudioVoiceExtPayload,
    pub raw_words: [u32; 6],
}

const _: () = assert!(core::mem::size_of::<AudioCommandPayload>() == 24);
const _: () = assert!(core::mem::align_of::<AudioCommandPayload>() == 4);
const _: () = {
    const fn assert_pod<T: Pod>() {}
    assert_pod::<AudioVoiceSpatialPayload>();
    assert_pod::<AudioListenerRotPayload>();
    assert_pod::<AudioAssetCommitPayload>();
    assert_pod::<AudioParamPayload>();
    assert_pod::<AudioVoiceExtPayload>();
    assert_pod::<[u32; 6]>();
    assert!(core::mem::size_of::<AudioVoiceSpatialPayload>() == 24);
    assert!(core::mem::size_of::<AudioListenerRotPayload>() == 24);
    assert!(core::mem::size_of::<AudioAssetCommitPayload>() == 24);
    assert!(core::mem::size_of::<AudioParamPayload>() == 24);
    assert!(core::mem::size_of::<AudioVoiceExtPayload>() == 24);
    assert!(core::mem::size_of::<[u32; 6]>() == 24);
};

// SAFETY: `AudioCommandPayload` is `#[repr(C)]`, `Copy`, `24 B`, `align(4)`, and every union arm
// (`AudioVoiceSpatialPayload`, `AudioListenerRotPayload`, `AudioAssetCommitPayload`,
// `AudioParamPayload`, `AudioVoiceExtPayload`, `[u32; 6]`) is `Pod + Zeroable` and exactly `24 B`
// with zero internal or trailing padding bytes.
unsafe impl Zeroable for AudioCommandPayload {}
// SAFETY: All bit patterns are valid for every `Pod` arm covering all 24 bytes of `AudioCommandPayload`,
// with no padding bytes or interior mutability.
unsafe impl Pod for AudioCommandPayload {}

/// Exact 32-byte audio command packet (`2` packets per 64-byte cache line).
#[repr(C, align(32))]
#[derive(Copy, Clone)]
pub struct AudioCommandPacket {
    /// Offset `0..1`: Raw `AUDIO_OP_*` discriminant (`0..=9`).
    pub opcode: u8,
    /// Offset `1..2`: Packed bus ID, priority tier, loop flag, and 3D spatial flag.
    pub bus_and_flags: u8,
    /// Offset `2..4`: Logical emitter/voice handle ID.
    pub voice_id: u16,
    /// Offset `4..8`: `asset_id` (`PlayVoice`/`CommitAsset`) or `sim_tick` (`Listener`/`Update`).
    pub asset_or_tick: u32,
    /// Offset `8..32`: 24-byte command union payload.
    pub payload: AudioCommandPayload,
}

const _: () = assert!(core::mem::size_of::<AudioCommandPacket>() == 32);
const _: () = assert!(core::mem::align_of::<AudioCommandPacket>() == 32);
const _: () = assert!(
    core::mem::size_of::<u8>()
        + core::mem::size_of::<u8>()
        + core::mem::size_of::<u16>()
        + core::mem::size_of::<u32>()
        + core::mem::size_of::<AudioCommandPayload>()
        == core::mem::size_of::<AudioCommandPacket>()
);

// SAFETY: `AudioCommandPacket` is `#[repr(C, align(32))]`, `Copy`, and the sum of its densely
// packed `Pod` fields (`1 + 1 + 2 + 4 + 24 = 32 B`) equals `size_of::<AudioCommandPacket>()`
// with zero implicit padding bytes and no interior mutability.
unsafe impl Zeroable for AudioCommandPacket {}
// SAFETY: Every field of `AudioCommandPacket` is `Pod` with no padding bytes (`1 + 1 + 2 + 4 + 24 == 32`),
// so all 32-byte patterns are valid and safely copyable across shared memory.
unsafe impl Pod for AudioCommandPacket {}

impl AudioCommandPacket {
    pub const SIZE: usize = 32;
    pub const ALIGN: usize = 32;

    #[inline]
    pub const fn nop() -> Self {
        Self {
            opcode: AUDIO_OP_NOP,
            bus_and_flags: 0,
            voice_id: 0,
            asset_or_tick: 0,
            payload: AudioCommandPayload { raw_words: [0; 6] },
        }
    }
}

/// Cache line 0 (`0..64` inside `AudioSpscRingBuffer`): Owned by Producer (Engine Worker).
#[repr(C, align(64))]
pub struct SpscProducerLine {
    /// Offset `0..4`: Monotonic write index (Producer `Release` store, Consumer `Acquire` load).
    pub head: AtomicU32,
    /// Offset `4..8`: Slot mask (`AUDIO_SPSC_MASK = 2047`).
    pub capacity_mask: u32,
    /// Offset `8..12`: Magic header (`AUDIO_SPSC_MAGIC = 0x4155_4431`).
    pub magic: u32,
    /// Offset `12..16`: Monotonic overflow drop counter.
    pub dropped_packets: AtomicU32,
    /// Offset `16..20`: Audio DSP ABI version (`DSP_ABI_VERSION = 0x0004_0000`).
    pub dsp_abi_version: u32,
    /// Offset `20..24`: Low 32 bits of `DSP_ABI_LAYOUT_HASH`.
    pub layout_hash_lo: u32,
    /// Offset `24..28`: High 32 bits of `DSP_ABI_LAYOUT_HASH`.
    pub layout_hash_hi: u32,
    /// Offset `28..32`: Negotiated `AudioContext` sample rate in Hz (e.g. `48_000`).
    pub sample_rate_hz: u32,
    /// Offset `32..64`: Cache-line isolation padding.
    pub _pad0: [u8; 32],
}

const _: () = assert!(core::mem::size_of::<SpscProducerLine>() == 64);
const _: () = assert!(core::mem::align_of::<SpscProducerLine>() == 64);
const _: () = assert!(core::mem::offset_of!(SpscProducerLine, dsp_abi_version) == 16);
const _: () = assert!(core::mem::offset_of!(SpscProducerLine, layout_hash_lo) == 20);
const _: () = assert!(core::mem::offset_of!(SpscProducerLine, layout_hash_hi) == 24);
const _: () = assert!(core::mem::offset_of!(SpscProducerLine, sample_rate_hz) == 28);
const _: () = assert!(core::mem::offset_of!(SpscProducerLine, _pad0) == 32);

impl SpscProducerLine {
    /// Strictly all-zero bit pattern so static producer lines reside in `.bss` (`SHT_NOBITS`).
    #[inline]
    pub const fn zeroed() -> Self {
        Self {
            head: AtomicU32::new(0),
            capacity_mask: 0,
            magic: 0,
            dropped_packets: AtomicU32::new(0),
            dsp_abi_version: 0,
            layout_hash_lo: 0,
            layout_hash_hi: 0,
            sample_rate_hz: 0,
            _pad0: [0; 32],
        }
    }

    /// Initializes producer header fields for ABI v4 SPSC synchronization.
    #[inline]
    pub fn init_v4(&mut self, sample_rate_hz: u32) {
        self.head.store(0, Ordering::Relaxed);
        self.capacity_mask = AUDIO_SPSC_MASK;
        self.magic = AUDIO_SPSC_MAGIC;
        self.dropped_packets.store(0, Ordering::Relaxed);
        self.dsp_abi_version = DSP_ABI_VERSION;
        self.layout_hash_lo = DSP_ABI_LAYOUT_HASH_LO;
        self.layout_hash_hi = DSP_ABI_LAYOUT_HASH_HI;
        self.sample_rate_hz = sample_rate_hz;
        self._pad0 = [0; 32];
    }

    /// Validates magic, mask, ABI version, and 64-bit structural layout hash.
    #[inline]
    pub fn validate_v4(&self) -> bool {
        self.magic == AUDIO_SPSC_MAGIC
            && self.capacity_mask == AUDIO_SPSC_MASK
            && self.dsp_abi_version == DSP_ABI_VERSION
            && self.layout_hash_lo == DSP_ABI_LAYOUT_HASH_LO
            && self.layout_hash_hi == DSP_ABI_LAYOUT_HASH_HI
    }
}

impl Default for SpscProducerLine {
    #[inline]
    fn default() -> Self {
        Self::zeroed()
    }
}

/// Cache line 2 (`128..192` inside `AudioSpscRingBuffer`): Owned by Consumer (`AudioWorklet`).
///
/// Separated from `SpscProducerLine` (`0..64`) by `_apple_l2_guard` (`64..128`) so producer and
/// consumer never share a 128-byte Apple Silicon cache line or Intel L2 spatial prefetcher pair.
#[repr(C, align(64))]
pub struct SpscConsumerLine {
    /// Offset `128..132` (local `0..4`): Monotonic read index (Consumer `Release` store).
    pub tail: AtomicU32,
    /// Offset `132..192` (local `4..64`): Cache-line isolation padding.
    pub _pad1: [u8; 60],
}

const _: () = assert!(core::mem::size_of::<SpscConsumerLine>() == 64);
const _: () = assert!(core::mem::align_of::<SpscConsumerLine>() == 64);

/// Cache lines 3..4 (`192..320` inside `AudioSpscRingBuffer`): Worklet -> UI/Engine telemetry.
///
/// Uses `AtomicU32` fields to match concurrent `Atomics.load`/`Atomics.store` across
/// `SharedArrayBuffer` without Rust data races. Co-located in the consumer-written 256B block
/// (`128..384`, separated from `SpscHostControlLine` at `384..512` by `_apple_l2_guard_consumer`)
/// so Engine Worker writes (`0..64`) and read-mostly `SpscHostControlLine` polls (`384..512`)
/// never false-share AudioWorklet's 375 Hz writes.
#[repr(C, align(64))]
#[derive(Debug)]
pub struct AudioTelemetryLine {
    /// Offset `192..196` (local `0..4`): Active mixed voices (`0..=64`).
    pub active_voices: AtomicU32,
    /// Offset `196..200` (local `4..8`): Last quantum DSP duration in Q24.8 microseconds.
    pub quantum_us_q8: AtomicU32,
    /// Offset `200..204` (local `8..12`): Left master peak (`f32::to_bits`).
    pub peak_l_bits: AtomicU32,
    /// Offset `204..208` (local `12..16`): Right master peak (`f32::to_bits`).
    pub peak_r_bits: AtomicU32,
    /// Offset `208..212` (local `16..20`): Cumulative ring/stream underrun counter.
    pub underrun_count: AtomicU32,
    /// Offset `212..216` (local `20..24`): Bitmask of streaming slots requesting chunk refill.
    pub stream_refill_mask: AtomicU32,
    /// Offset `216..220` (local `24..28`): Monotonic sequence counter bumped when a voice ends/steals.
    pub voice_ended_seq: AtomicU32,
    /// Offset `220..224` (local `28..32`): Most recently ended logical `voice_id` (`0..=65535`).
    pub last_ended_voice_id: AtomicU32,
    /// Offset `224..288` (local `32..96`): 32 packed `u16` ended voice IDs (2 per `u32`, `slot = seq & 31`).
    pub voice_ended_ring_packed: [AtomicU32; 16],
    /// Offset `288..292` (local `96..100`): Cumulative priority voice steal count.
    pub stolen_voices_count: AtomicU32,
    /// Offset `292..296` (local `100..104`): Ring/transfer overrun saturation count.
    pub overrun_count: AtomicU32,
    /// Offset `296..300` (local `104..108`): Lookahead brickwall limiter peak gain reduction in Q16.16 dB.
    pub limiter_gr_q16: AtomicU32,
    /// Offset `300..304` (local `108..112`): Packets dropped inside DSP inbox/command validation.
    pub dsp_dropped_packets: AtomicU32,
    /// Offset `304..308` (local `112..116`): `1` when FDN reverb tail is active, `0` when silence-bypassed.
    pub reverb_active_flag: AtomicU32,
    /// Offset `308..320` (local `116..128`): Cache-line isolation padding.
    pub _pad2: [u8; 12],
}

const _: () = assert!(core::mem::size_of::<AudioTelemetryLine>() == 128);
const _: () = assert!(core::mem::align_of::<AudioTelemetryLine>() == 64);
const _: () = assert!(core::mem::offset_of!(AudioTelemetryLine, voice_ended_ring_packed) == 32);
const _: () = assert!(core::mem::offset_of!(AudioTelemetryLine, stolen_voices_count) == 96);
const _: () = assert!(core::mem::offset_of!(AudioTelemetryLine, overrun_count) == 100);
const _: () = assert!(core::mem::offset_of!(AudioTelemetryLine, limiter_gr_q16) == 104);
const _: () = assert!(core::mem::offset_of!(AudioTelemetryLine, dsp_dropped_packets) == 108);
const _: () = assert!(core::mem::offset_of!(AudioTelemetryLine, reverb_active_flag) == 112);
const _: () = assert!(core::mem::offset_of!(AudioTelemetryLine, _pad2) == 116);

impl AudioTelemetryLine {
    /// Strictly all-zero bit pattern so static telemetry lines reside in `.bss` (`SHT_NOBITS`).
    #[inline]
    pub const fn zeroed() -> Self {
        Self {
            active_voices: AtomicU32::new(0),
            quantum_us_q8: AtomicU32::new(0),
            peak_l_bits: AtomicU32::new(0),
            peak_r_bits: AtomicU32::new(0),
            underrun_count: AtomicU32::new(0),
            stream_refill_mask: AtomicU32::new(0),
            voice_ended_seq: AtomicU32::new(0),
            last_ended_voice_id: AtomicU32::new(0),
            voice_ended_ring_packed: [const { AtomicU32::new(0) }; 16],
            stolen_voices_count: AtomicU32::new(0),
            overrun_count: AtomicU32::new(0),
            limiter_gr_q16: AtomicU32::new(0),
            dsp_dropped_packets: AtomicU32::new(0),
            reverb_active_flag: AtomicU32::new(0),
            _pad2: [0; 12],
        }
    }

    #[inline]
    pub const fn new() -> Self {
        Self::zeroed()
    }

    #[inline]
    pub fn reset(&self) {
        self.active_voices.store(0, Ordering::Relaxed);
        self.quantum_us_q8.store(0, Ordering::Relaxed);
        self.peak_l_bits.store(0, Ordering::Relaxed);
        self.peak_r_bits.store(0, Ordering::Relaxed);
        self.underrun_count.store(0, Ordering::Relaxed);
        self.stream_refill_mask.store(0, Ordering::Relaxed);
        self.voice_ended_seq.store(0, Ordering::Relaxed);
        self.last_ended_voice_id.store(0, Ordering::Relaxed);
        for word in &self.voice_ended_ring_packed {
            word.store(0, Ordering::Relaxed);
        }
        self.stolen_voices_count.store(0, Ordering::Relaxed);
        self.overrun_count.store(0, Ordering::Relaxed);
        self.limiter_gr_q16.store(0, Ordering::Relaxed);
        self.dsp_dropped_packets.store(0, Ordering::Relaxed);
        self.reverb_active_flag.store(0, Ordering::Relaxed);
    }

    /// Writes `voice_id` into the 32-entry lock-free ring (`slot = seq & 31`) and `last_ended_voice_id`,
    /// then advances `voice_ended_seq` with `Ordering::Release`.
    #[inline]
    pub fn store_voice_ended(&self, voice_id: u16) {
        let seq = self.voice_ended_seq.load(Ordering::Relaxed);
        let slot = (seq & AUDIO_VOICE_ENDED_RING_MASK) as usize;
        let word_idx = slot >> 1;
        let shift = (slot & 1) << 4;
        let prev = self.voice_ended_ring_packed[word_idx].load(Ordering::Relaxed);
        let next = (prev & !(0xFFFF << shift)) | ((voice_id as u32) << shift);
        self.voice_ended_ring_packed[word_idx].store(next, Ordering::Relaxed);
        self.last_ended_voice_id
            .store(voice_id as u32, Ordering::Relaxed);
        self.voice_ended_seq
            .store(seq.wrapping_add(1), Ordering::Release);
    }

    /// Loads one `u16` voice ID from the 32-entry ring at `slot & 31`.
    #[inline]
    pub fn load_voice_ended_ring_entry(&self, slot: usize) -> u16 {
        let idx = slot & (AUDIO_VOICE_ENDED_RING_MASK as usize);
        let word = self.voice_ended_ring_packed[idx >> 1].load(Ordering::Acquire);
        ((word >> ((idx & 1) << 4)) & 0xFFFF) as u16
    }

    #[inline]
    pub fn store_quantum_metrics(
        &self,
        active_voices: u32,
        peak_l_bits: u32,
        peak_r_bits: u32,
        underrun_count: u32,
        stream_refill_mask: u32,
    ) {
        self.active_voices.store(active_voices, Ordering::Relaxed);
        self.peak_l_bits.store(peak_l_bits, Ordering::Relaxed);
        self.peak_r_bits.store(peak_r_bits, Ordering::Relaxed);
        self.underrun_count.store(underrun_count, Ordering::Relaxed);
        self.stream_refill_mask
            .store(stream_refill_mask, Ordering::Relaxed);
    }

    #[inline]
    pub fn load_active_voices(&self) -> u32 {
        self.active_voices.load(Ordering::Relaxed)
    }

    #[inline]
    pub fn load_quantum_us_q8(&self) -> u32 {
        self.quantum_us_q8.load(Ordering::Relaxed)
    }

    #[inline]
    pub fn load_peak_l_bits(&self) -> u32 {
        self.peak_l_bits.load(Ordering::Relaxed)
    }

    #[inline]
    pub fn load_peak_r_bits(&self) -> u32 {
        self.peak_r_bits.load(Ordering::Relaxed)
    }

    #[inline]
    pub fn load_underrun_count(&self) -> u32 {
        self.underrun_count.load(Ordering::Relaxed)
    }

    #[inline]
    pub fn load_stream_refill_mask(&self) -> u32 {
        self.stream_refill_mask.load(Ordering::Relaxed)
    }

    #[inline]
    pub fn load_voice_ended_seq(&self) -> u32 {
        self.voice_ended_seq.load(Ordering::Relaxed)
    }

    #[inline]
    pub fn load_last_ended_voice_id(&self) -> u32 {
        self.last_ended_voice_id.load(Ordering::Relaxed)
    }

    #[inline]
    pub fn store_extended_metrics(
        &self,
        stolen_voices_count: u32,
        overrun_count: u32,
        limiter_gr_q16: u32,
        dsp_dropped_packets: u32,
        reverb_active_flag: u32,
    ) {
        self.stolen_voices_count
            .store(stolen_voices_count, Ordering::Relaxed);
        self.overrun_count.store(overrun_count, Ordering::Relaxed);
        self.limiter_gr_q16.store(limiter_gr_q16, Ordering::Relaxed);
        self.dsp_dropped_packets
            .store(dsp_dropped_packets, Ordering::Relaxed);
        self.reverb_active_flag
            .store(reverb_active_flag, Ordering::Relaxed);
    }

    #[inline]
    pub fn load_stolen_voices_count(&self) -> u32 {
        self.stolen_voices_count.load(Ordering::Relaxed)
    }

    #[inline]
    pub fn load_overrun_count(&self) -> u32 {
        self.overrun_count.load(Ordering::Relaxed)
    }

    #[inline]
    pub fn load_limiter_gr_q16(&self) -> u32 {
        self.limiter_gr_q16.load(Ordering::Relaxed)
    }

    #[inline]
    pub fn load_dsp_dropped_packets(&self) -> u32 {
        self.dsp_dropped_packets.load(Ordering::Relaxed)
    }

    #[inline]
    pub fn load_reverb_active_flag(&self) -> u32 {
        self.reverb_active_flag.load(Ordering::Relaxed)
    }
}

impl Default for AudioTelemetryLine {
    #[inline]
    fn default() -> Self {
        Self::zeroed()
    }
}

/// Cache lines 6..7 (`384..512` inside `AudioSpscRingBuffer`): Dedicated 128B-isolated
/// read-mostly Host Control Line written exclusively by Main Thread `AudioEngineHost`.
///
/// Keeping `host_flags` off `128..384` ensures Engine Worker's per-frame/per-batch polls
/// never steal MESI Exclusive ownership from AudioWorklet's 375 Hz `tail` + telemetry writes
/// on either 64B x86-64 or 128B Apple Silicon / Intel L2 spatial-prefetcher architectures.
#[repr(C, align(128))]
#[derive(Debug)]
pub struct SpscHostControlLine {
    /// Offset `384..388` (local `0..4`): Atomic host lifecycle bitmask (`AUDIO_HOST_FLAG_*`).
    pub host_flags: AtomicU32,
    /// Offset `388..512` (local `4..128`): 128-byte cache-line isolation padding.
    pub _pad_ctrl: [u8; 124],
}

const _: () = assert!(core::mem::size_of::<SpscHostControlLine>() == 128);
const _: () = assert!(core::mem::align_of::<SpscHostControlLine>() == 128);

impl SpscHostControlLine {
    /// Strictly all-zero bit pattern so static host control lines reside in `.bss` (`SHT_NOBITS`).
    #[inline]
    pub const fn zeroed() -> Self {
        Self {
            host_flags: AtomicU32::new(0),
            _pad_ctrl: [0; 124],
        }
    }

    #[inline]
    pub const fn new() -> Self {
        Self::zeroed()
    }

    #[inline]
    pub fn load_host_flags(&self) -> u32 {
        self.host_flags.load(Ordering::Acquire)
    }

    #[inline]
    pub fn store_host_flags(&self, flags: u32) {
        self.host_flags.store(flags, Ordering::Release);
    }

    #[inline]
    pub fn set_host_flag(&self, mask: u32) -> u32 {
        self.host_flags.fetch_or(mask, Ordering::AcqRel)
    }

    #[inline]
    pub fn clear_host_flag(&self, mask: u32) -> u32 {
        self.host_flags.fetch_and(!mask, Ordering::AcqRel)
    }
}

impl Default for SpscHostControlLine {
    #[inline]
    fn default() -> Self {
        Self::zeroed()
    }
}

/// Complete `66,048`-byte (`512 B` 4 × 128B-isolated header + `2048 * 32 B` slots) Audio SPSC Ring Buffer.
///
/// Aligned to `128` bytes (`516 * 128 B = 66,048 B`) so Producer (`0..64`, Engine Worker),
/// Consumer/Telemetry (`128..320`, AudioWorklet), Host Control (`384..512`, Main Thread),
/// and `slots` (`512..`) occupy disjoint 128-byte Apple Silicon / Intel L2 prefetcher blocks.
#[repr(C, align(128))]
pub struct AudioSpscRingBuffer {
    /// Bytes `0..64`: Producer-owned cache line (Engine Worker writes `head` & `dropped_packets`).
    pub producer: SpscProducerLine,
    /// Bytes `64..128`: Apple Silicon M-series 128B / Intel L2 spatial prefetcher false-sharing guard.
    pub _apple_l2_guard: [u8; 64],
    /// Bytes `128..192`: Consumer-owned cache line (`AudioWorklet` writes `tail`).
    pub consumer: SpscConsumerLine,
    /// Bytes `192..320`: Worklet-published telemetry lines (co-located with Consumer in `128..384`).
    pub telemetry: AudioTelemetryLine,
    /// Bytes `320..384`: Apple Silicon 128B / Intel L2 spatial prefetcher guard isolating Consumer/Telemetry from Host Control.
    pub _apple_l2_guard_consumer: [u8; 64],
    /// Bytes `384..512`: Read-mostly 128B-isolated Host Control line (`host_flags`, Main Thread writer).
    pub host_control: SpscHostControlLine,
    /// Bytes `512..66048`: `2048` fixed 32-byte command packet slots.
    pub slots: [AudioCommandPacket; AUDIO_SPSC_CAPACITY],
}

const _: () = assert!(core::mem::size_of::<AudioSpscRingBuffer>() == AUDIO_SPSC_TOTAL_BYTES);
const _: () = assert!(core::mem::align_of::<AudioSpscRingBuffer>() == 128);
const _: () = assert!(core::mem::offset_of!(AudioSpscRingBuffer, _apple_l2_guard_consumer) == 320);
const _: () = assert!(core::mem::offset_of!(AudioSpscRingBuffer, host_control) == 384);
const _: () = assert!(core::mem::offset_of!(AudioSpscRingBuffer, slots) == 512);

impl AudioSpscRingBuffer {
    /// Zero-initialized ring buffer suitable for `.bss` static allocation.
    #[inline]
    pub const fn zeroed() -> Self {
        Self {
            producer: SpscProducerLine::zeroed(),
            _apple_l2_guard: [0; 64],
            consumer: SpscConsumerLine {
                tail: AtomicU32::new(0),
                _pad1: [0; 60],
            },
            telemetry: AudioTelemetryLine::zeroed(),
            _apple_l2_guard_consumer: [0; 64],
            host_control: SpscHostControlLine {
                host_flags: AtomicU32::new(0),
                _pad_ctrl: [0; 124],
            },
            slots: [AudioCommandPacket::nop(); AUDIO_SPSC_CAPACITY],
        }
    }

    /// Initializes the SPSC ring header for ABI v4 synchronization.
    #[inline]
    pub fn init_v4(&mut self, sample_rate_hz: u32) {
        self.producer.init_v4(sample_rate_hz);
        self.consumer.tail.store(0, Ordering::Relaxed);
        self.telemetry.reset();
        self.host_control.store_host_flags(0);
    }

    /// Validates that producer magic, capacity mask, ABI version, and layout hash match v4.
    #[inline]
    pub fn validate_v4(&self) -> bool {
        self.producer.validate_v4()
    }
}

/// 128-byte header for each Mode B (`crossOriginIsolated === false`) Transferable `ArrayBuffer`.
#[repr(C, align(64))]
#[derive(Clone, Copy, Debug, PartialEq, Eq, Pod, Zeroable)]
pub struct AudioTransferBatchHeader {
    /// Offset `0..4`: Number of valid packets in `packets[0..packet_count]` (`<= 128`).
    pub packet_count: u32,
    /// Offset `4..8`: Must equal `AUDIO_SPSC_MAGIC` (`0x4155_4431`).
    pub magic: u32,
    /// Offset `8..12`: Simulation tick that produced this batch.
    pub sim_tick: u32,
    /// Offset `12..16`: Batch transport flags (`AUDIO_TRANSFER_FLAG_*` + upper byte ABI major).
    pub flags: u32,
    /// Offset `16..20`: Returned telemetry `active_voices` on recycle from Worklet.
    pub active_voices: u32,
    /// Offset `20..24`: Returned telemetry `quantum_us_q8`.
    pub quantum_us_q8: u32,
    /// Offset `24..28`: Returned telemetry `peak_l_bits`.
    pub peak_l_bits: u32,
    /// Offset `28..32`: Returned telemetry `peak_r_bits`.
    pub peak_r_bits: u32,
    /// Offset `32..36`: Returned telemetry `underrun_count`.
    pub underrun_count: u32,
    /// Offset `36..40`: Returned telemetry `stream_refill_mask`.
    pub stream_refill_mask: u32,
    /// Offset `40..44`: Returned telemetry `voice_ended_seq`.
    pub voice_ended_seq: u32,
    /// Offset `44..48`: Returned telemetry `last_ended_voice_id`.
    pub last_ended_voice_id: u32,
    /// Offset `48..112`: Returned 32-entry packed ended voice ID ring (2 × `u16` per `u32`).
    pub voice_ended_ring_packed: [u32; 16],
    /// Offset `112..116`: Returned telemetry `stolen_voices_count`.
    pub stolen_voices_count: u32,
    /// Offset `116..120`: Returned telemetry `overrun_count`.
    pub overrun_count: u32,
    /// Offset `120..124`: Returned telemetry `limiter_gr_q16`.
    pub limiter_gr_q16: u32,
    /// Offset `124..128`: Returned telemetry `dsp_dropped_packets`.
    pub dsp_dropped_packets: u32,
}

const _: () = assert!(core::mem::size_of::<AudioTransferBatchHeader>() == 128);
const _: () = assert!(core::mem::align_of::<AudioTransferBatchHeader>() == 64);
const _: () =
    assert!(core::mem::offset_of!(AudioTransferBatchHeader, voice_ended_ring_packed) == 48);
const _: () = assert!(core::mem::offset_of!(AudioTransferBatchHeader, stolen_voices_count) == 112);
const _: () = assert!(core::mem::offset_of!(AudioTransferBatchHeader, overrun_count) == 116);
const _: () = assert!(core::mem::offset_of!(AudioTransferBatchHeader, limiter_gr_q16) == 120);
const _: () = assert!(core::mem::offset_of!(AudioTransferBatchHeader, dsp_dropped_packets) == 124);

/// Exact `4,224`-byte (`128 B` header + `128 * 32 B` slots) Mode B Ping-Pong Transferable Buffer.
#[repr(C, align(64))]
#[derive(Copy, Clone)]
pub struct AudioTransferBatchBuffer {
    /// Bytes `0..128`: Batch header & returned worklet telemetry.
    pub header: AudioTransferBatchHeader,
    /// Bytes `128..4224`: Up to `128` 32-byte audio command packets.
    pub packets: [AudioCommandPacket; AUDIO_TRANSFER_BATCH_CAPACITY],
}

const _: () =
    assert!(core::mem::size_of::<AudioTransferBatchBuffer>() == AUDIO_TRANSFER_BATCH_TOTAL_BYTES);
const _: () = assert!(core::mem::align_of::<AudioTransferBatchBuffer>() == 64);
const _: () = assert!(core::mem::offset_of!(AudioTransferBatchBuffer, packets) == 128);

const FNV1A_64_OFFSET_BASIS: u64 = 0xcbf2_9ce4_8422_2325;
const FNV1A_64_PRIME: u64 = 0x0000_0100_0000_01b3;

const fn fnv1a_mix_u8(hash: u64, byte: u8) -> u64 {
    (hash ^ (byte as u64)).wrapping_mul(FNV1A_64_PRIME)
}

const fn fnv1a_mix_u32(mut hash: u64, val: u32) -> u64 {
    let bytes = val.to_le_bytes();
    let mut i = 0;
    while i < 4 {
        hash = fnv1a_mix_u8(hash, bytes[i]);
        i += 1;
    }
    hash
}

const fn fnv1a_mix_usize(mut hash: u64, val: usize) -> u64 {
    let bytes = (val as u64).to_le_bytes();
    let mut i = 0;
    while i < 8 {
        hash = fnv1a_mix_u8(hash, bytes[i]);
        i += 1;
    }
    hash
}

const fn compute_dsp_abi_layout_hash() -> u64 {
    let mut h = FNV1A_64_OFFSET_BASIS;
    h = fnv1a_mix_u32(h, DSP_ABI_VERSION);

    // AudioSpscRingBuffer
    h = fnv1a_mix_usize(h, core::mem::size_of::<AudioSpscRingBuffer>());
    h = fnv1a_mix_usize(h, core::mem::align_of::<AudioSpscRingBuffer>());
    h = fnv1a_mix_usize(h, core::mem::offset_of!(AudioSpscRingBuffer, producer));
    h = fnv1a_mix_usize(
        h,
        core::mem::offset_of!(AudioSpscRingBuffer, _apple_l2_guard),
    );
    h = fnv1a_mix_usize(h, core::mem::offset_of!(AudioSpscRingBuffer, consumer));
    h = fnv1a_mix_usize(h, core::mem::offset_of!(AudioSpscRingBuffer, telemetry));
    h = fnv1a_mix_usize(
        h,
        core::mem::offset_of!(AudioSpscRingBuffer, _apple_l2_guard_consumer),
    );
    h = fnv1a_mix_usize(h, core::mem::offset_of!(AudioSpscRingBuffer, host_control));
    h = fnv1a_mix_usize(h, core::mem::offset_of!(AudioSpscRingBuffer, slots));

    // SpscProducerLine
    h = fnv1a_mix_usize(h, core::mem::size_of::<SpscProducerLine>());
    h = fnv1a_mix_usize(h, core::mem::align_of::<SpscProducerLine>());
    h = fnv1a_mix_usize(h, core::mem::offset_of!(SpscProducerLine, head));
    h = fnv1a_mix_usize(h, core::mem::offset_of!(SpscProducerLine, capacity_mask));
    h = fnv1a_mix_usize(h, core::mem::offset_of!(SpscProducerLine, magic));
    h = fnv1a_mix_usize(h, core::mem::offset_of!(SpscProducerLine, dropped_packets));
    h = fnv1a_mix_usize(h, core::mem::offset_of!(SpscProducerLine, dsp_abi_version));
    h = fnv1a_mix_usize(h, core::mem::offset_of!(SpscProducerLine, layout_hash_lo));
    h = fnv1a_mix_usize(h, core::mem::offset_of!(SpscProducerLine, layout_hash_hi));
    h = fnv1a_mix_usize(h, core::mem::offset_of!(SpscProducerLine, sample_rate_hz));
    h = fnv1a_mix_usize(h, core::mem::offset_of!(SpscProducerLine, _pad0));

    // SpscConsumerLine
    h = fnv1a_mix_usize(h, core::mem::size_of::<SpscConsumerLine>());
    h = fnv1a_mix_usize(h, core::mem::align_of::<SpscConsumerLine>());
    h = fnv1a_mix_usize(h, core::mem::offset_of!(SpscConsumerLine, tail));
    h = fnv1a_mix_usize(h, core::mem::offset_of!(SpscConsumerLine, _pad1));

    // AudioTelemetryLine
    h = fnv1a_mix_usize(h, core::mem::size_of::<AudioTelemetryLine>());
    h = fnv1a_mix_usize(h, core::mem::align_of::<AudioTelemetryLine>());
    h = fnv1a_mix_usize(h, core::mem::offset_of!(AudioTelemetryLine, active_voices));
    h = fnv1a_mix_usize(h, core::mem::offset_of!(AudioTelemetryLine, quantum_us_q8));
    h = fnv1a_mix_usize(h, core::mem::offset_of!(AudioTelemetryLine, peak_l_bits));
    h = fnv1a_mix_usize(h, core::mem::offset_of!(AudioTelemetryLine, peak_r_bits));
    h = fnv1a_mix_usize(h, core::mem::offset_of!(AudioTelemetryLine, underrun_count));
    h = fnv1a_mix_usize(
        h,
        core::mem::offset_of!(AudioTelemetryLine, stream_refill_mask),
    );
    h = fnv1a_mix_usize(
        h,
        core::mem::offset_of!(AudioTelemetryLine, voice_ended_seq),
    );
    h = fnv1a_mix_usize(
        h,
        core::mem::offset_of!(AudioTelemetryLine, last_ended_voice_id),
    );
    h = fnv1a_mix_usize(
        h,
        core::mem::offset_of!(AudioTelemetryLine, voice_ended_ring_packed),
    );
    h = fnv1a_mix_usize(
        h,
        core::mem::offset_of!(AudioTelemetryLine, stolen_voices_count),
    );
    h = fnv1a_mix_usize(h, core::mem::offset_of!(AudioTelemetryLine, overrun_count));
    h = fnv1a_mix_usize(h, core::mem::offset_of!(AudioTelemetryLine, limiter_gr_q16));
    h = fnv1a_mix_usize(
        h,
        core::mem::offset_of!(AudioTelemetryLine, dsp_dropped_packets),
    );
    h = fnv1a_mix_usize(
        h,
        core::mem::offset_of!(AudioTelemetryLine, reverb_active_flag),
    );
    h = fnv1a_mix_usize(h, core::mem::offset_of!(AudioTelemetryLine, _pad2));

    // SpscHostControlLine
    h = fnv1a_mix_usize(h, core::mem::size_of::<SpscHostControlLine>());
    h = fnv1a_mix_usize(h, core::mem::align_of::<SpscHostControlLine>());
    h = fnv1a_mix_usize(h, core::mem::offset_of!(SpscHostControlLine, host_flags));
    h = fnv1a_mix_usize(h, core::mem::offset_of!(SpscHostControlLine, _pad_ctrl));

    // AudioCommandPacket
    h = fnv1a_mix_usize(h, core::mem::size_of::<AudioCommandPacket>());
    h = fnv1a_mix_usize(h, core::mem::align_of::<AudioCommandPacket>());
    h = fnv1a_mix_usize(h, core::mem::offset_of!(AudioCommandPacket, opcode));
    h = fnv1a_mix_usize(h, core::mem::offset_of!(AudioCommandPacket, bus_and_flags));
    h = fnv1a_mix_usize(h, core::mem::offset_of!(AudioCommandPacket, voice_id));
    h = fnv1a_mix_usize(h, core::mem::offset_of!(AudioCommandPacket, asset_or_tick));
    h = fnv1a_mix_usize(h, core::mem::offset_of!(AudioCommandPacket, payload));

    // AudioVoiceSpatialPayload
    h = fnv1a_mix_usize(h, core::mem::size_of::<AudioVoiceSpatialPayload>());
    h = fnv1a_mix_usize(h, core::mem::align_of::<AudioVoiceSpatialPayload>());
    h = fnv1a_mix_usize(h, core::mem::offset_of!(AudioVoiceSpatialPayload, pos_xyz));
    h = fnv1a_mix_usize(
        h,
        core::mem::offset_of!(AudioVoiceSpatialPayload, gain_q2_14),
    );
    h = fnv1a_mix_usize(
        h,
        core::mem::offset_of!(AudioVoiceSpatialPayload, pitch_q4_12),
    );
    h = fnv1a_mix_usize(
        h,
        core::mem::offset_of!(AudioVoiceSpatialPayload, obstruction_unorm16),
    );
    h = fnv1a_mix_usize(
        h,
        core::mem::offset_of!(AudioVoiceSpatialPayload, occlusion_unorm16),
    );
    h = fnv1a_mix_usize(
        h,
        core::mem::offset_of!(AudioVoiceSpatialPayload, reverb_send_unorm16),
    );
    h = fnv1a_mix_usize(
        h,
        core::mem::offset_of!(AudioVoiceSpatialPayload, fade_samples_u16),
    );

    // AudioListenerRotPayload
    h = fnv1a_mix_usize(h, core::mem::size_of::<AudioListenerRotPayload>());
    h = fnv1a_mix_usize(h, core::mem::align_of::<AudioListenerRotPayload>());
    h = fnv1a_mix_usize(h, core::mem::offset_of!(AudioListenerRotPayload, quat_xyzw));
    h = fnv1a_mix_usize(h, core::mem::offset_of!(AudioListenerRotPayload, _reserved));

    // AudioAssetCommitPayload
    h = fnv1a_mix_usize(h, core::mem::size_of::<AudioAssetCommitPayload>());
    h = fnv1a_mix_usize(h, core::mem::align_of::<AudioAssetCommitPayload>());
    h = fnv1a_mix_usize(
        h,
        core::mem::offset_of!(AudioAssetCommitPayload, slab_byte_offset),
    );
    h = fnv1a_mix_usize(
        h,
        core::mem::offset_of!(AudioAssetCommitPayload, sample_frames),
    );
    h = fnv1a_mix_usize(
        h,
        core::mem::offset_of!(AudioAssetCommitPayload, loop_start_frame),
    );
    h = fnv1a_mix_usize(
        h,
        core::mem::offset_of!(AudioAssetCommitPayload, loop_end_frame),
    );
    h = fnv1a_mix_usize(
        h,
        core::mem::offset_of!(AudioAssetCommitPayload, sample_rate_hz),
    );
    h = fnv1a_mix_usize(
        h,
        core::mem::offset_of!(AudioAssetCommitPayload, encoding_and_channels),
    );
    h = fnv1a_mix_usize(h, core::mem::offset_of!(AudioAssetCommitPayload, _reserved));

    // AudioParamPayload
    h = fnv1a_mix_usize(h, core::mem::size_of::<AudioParamPayload>());
    h = fnv1a_mix_usize(h, core::mem::align_of::<AudioParamPayload>());
    h = fnv1a_mix_usize(h, core::mem::offset_of!(AudioParamPayload, param_id));
    h = fnv1a_mix_usize(h, core::mem::offset_of!(AudioParamPayload, flags));
    h = fnv1a_mix_usize(h, core::mem::offset_of!(AudioParamPayload, value_f32));
    h = fnv1a_mix_usize(h, core::mem::offset_of!(AudioParamPayload, smooth_ms));
    h = fnv1a_mix_usize(h, core::mem::offset_of!(AudioParamPayload, value_u32));
    h = fnv1a_mix_usize(h, core::mem::offset_of!(AudioParamPayload, _reserved));

    // AudioVoiceExtPayload
    h = fnv1a_mix_usize(h, core::mem::size_of::<AudioVoiceExtPayload>());
    h = fnv1a_mix_usize(h, core::mem::align_of::<AudioVoiceExtPayload>());
    h = fnv1a_mix_usize(
        h,
        core::mem::offset_of!(AudioVoiceExtPayload, start_offset_frames),
    );
    h = fnv1a_mix_usize(h, core::mem::offset_of!(AudioVoiceExtPayload, ext_flags));
    h = fnv1a_mix_usize(
        h,
        core::mem::offset_of!(AudioVoiceExtPayload, reverb_preset),
    );
    h = fnv1a_mix_usize(
        h,
        core::mem::offset_of!(AudioVoiceExtPayload, cone_outer_gain_unorm8),
    );
    h = fnv1a_mix_usize(h, core::mem::offset_of!(AudioVoiceExtPayload, vel_cm_s));
    h = fnv1a_mix_usize(
        h,
        core::mem::offset_of!(AudioVoiceExtPayload, cone_inner_cos_snorm16),
    );
    h = fnv1a_mix_usize(
        h,
        core::mem::offset_of!(AudioVoiceExtPayload, cone_dir_snorm16),
    );
    h = fnv1a_mix_usize(
        h,
        core::mem::offset_of!(AudioVoiceExtPayload, cone_outer_cos_snorm16),
    );

    // AudioTransferBatchHeader
    h = fnv1a_mix_usize(h, core::mem::size_of::<AudioTransferBatchHeader>());
    h = fnv1a_mix_usize(h, core::mem::align_of::<AudioTransferBatchHeader>());
    h = fnv1a_mix_usize(
        h,
        core::mem::offset_of!(AudioTransferBatchHeader, packet_count),
    );
    h = fnv1a_mix_usize(h, core::mem::offset_of!(AudioTransferBatchHeader, magic));
    h = fnv1a_mix_usize(h, core::mem::offset_of!(AudioTransferBatchHeader, sim_tick));
    h = fnv1a_mix_usize(h, core::mem::offset_of!(AudioTransferBatchHeader, flags));
    h = fnv1a_mix_usize(
        h,
        core::mem::offset_of!(AudioTransferBatchHeader, active_voices),
    );
    h = fnv1a_mix_usize(
        h,
        core::mem::offset_of!(AudioTransferBatchHeader, quantum_us_q8),
    );
    h = fnv1a_mix_usize(
        h,
        core::mem::offset_of!(AudioTransferBatchHeader, peak_l_bits),
    );
    h = fnv1a_mix_usize(
        h,
        core::mem::offset_of!(AudioTransferBatchHeader, peak_r_bits),
    );
    h = fnv1a_mix_usize(
        h,
        core::mem::offset_of!(AudioTransferBatchHeader, underrun_count),
    );
    h = fnv1a_mix_usize(
        h,
        core::mem::offset_of!(AudioTransferBatchHeader, stream_refill_mask),
    );
    h = fnv1a_mix_usize(
        h,
        core::mem::offset_of!(AudioTransferBatchHeader, voice_ended_seq),
    );
    h = fnv1a_mix_usize(
        h,
        core::mem::offset_of!(AudioTransferBatchHeader, last_ended_voice_id),
    );
    h = fnv1a_mix_usize(
        h,
        core::mem::offset_of!(AudioTransferBatchHeader, voice_ended_ring_packed),
    );
    h = fnv1a_mix_usize(
        h,
        core::mem::offset_of!(AudioTransferBatchHeader, stolen_voices_count),
    );
    h = fnv1a_mix_usize(
        h,
        core::mem::offset_of!(AudioTransferBatchHeader, overrun_count),
    );
    h = fnv1a_mix_usize(
        h,
        core::mem::offset_of!(AudioTransferBatchHeader, limiter_gr_q16),
    );
    h = fnv1a_mix_usize(
        h,
        core::mem::offset_of!(AudioTransferBatchHeader, dsp_dropped_packets),
    );

    // AudioTransferBatchBuffer
    h = fnv1a_mix_usize(h, core::mem::size_of::<AudioTransferBatchBuffer>());
    h = fnv1a_mix_usize(h, core::mem::align_of::<AudioTransferBatchBuffer>());
    h = fnv1a_mix_usize(h, core::mem::offset_of!(AudioTransferBatchBuffer, header));
    h = fnv1a_mix_usize(h, core::mem::offset_of!(AudioTransferBatchBuffer, packets));

    h
}

/// Compile-time FNV-1a-64 hash over the size, alignment, and field offsets of the Audio ABI v4 structures.
pub const DSP_ABI_LAYOUT_HASH: u64 = compute_dsp_abi_layout_hash();
/// Low 32 bits of [`DSP_ABI_LAYOUT_HASH`].
pub const DSP_ABI_LAYOUT_HASH_LO: u32 = (DSP_ABI_LAYOUT_HASH & 0xFFFF_FFFF) as u32;
/// High 32 bits of [`DSP_ABI_LAYOUT_HASH`].
pub const DSP_ABI_LAYOUT_HASH_HI: u32 = (DSP_ABI_LAYOUT_HASH >> 32) as u32;

const _: () = assert!(DSP_ABI_LAYOUT_HASH != 0);
