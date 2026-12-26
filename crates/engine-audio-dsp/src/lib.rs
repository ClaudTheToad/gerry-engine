//! `#![no_std]` Zero-Glue Raw C-ABI AudioWorklet 3D Spatial & Psychoacoustic Wasm DSP Engine
//! (`crates/engine-audio-dsp`).
//!
//! - Zero `wasm-bindgen`, zero `std`/`alloc`, zero JS imports: instantiates synchronously inside
//!   `AudioWorkletProcessor` via `new WebAssembly.Instance(dspModule, {})`.
//! - Fixed `64.0 MiB` linear memory (`1,024` pages, `0` `memory.grow()`), `56.0 MiB` static `.bss` sample slab.
//! - `16 + 2` `F32x4` `simd128` SoA voice batches (`64` active + `8` `8.0 ms` click-free steal-fade lanes).
//! - 8×16-sample sub-quantum control loop with Cytomic Trapezoidal SVF (Obstruction `800–1500 Hz` vs
//!   Occlusion `<= 500 Hz`), branchless SIMD subnormal/NaN/Inf flushing, pole-safe Woodworth ITD +
//!   bounded ILD + series Top-8 32-tap Elevation MagLS HRTF FIR, 5-bus priority ducking & `2.4 kHz`
//!   spectral notch, 8-line Jot Householder FDN stereo reverb with DC blocker, and `1.5 ms` $O(1)$
//!   sliding-max 4× true-peak lookahead brickwall limiter.

#![cfg_attr(target_arch = "wasm32", no_std)]

pub mod assets;
pub mod math;
pub mod reverb_limiter;
pub mod simd;
pub mod spatial;
pub mod svf;
pub mod voices;

use assets::{SampleSlab, DSP_SLAB_CAPACITY_BYTES};
use core::cell::UnsafeCell;
use core::sync::atomic::Ordering;
use engine_abi::{
    AudioAssetCommitPayload, AudioCommandPacket, AudioTelemetryLine, AUDIO_WASM_INBOX_CAPACITY,
};
use voices::DspEngine;

pub const AUDIO_QUANTUM_FRAMES: usize = 128;

/// Static interior-mutability wrapper.
/// - On single-threaded `wasm32` (`not(target_feature = "atomics")`), zero-overhead single-thread access.
/// - On native multi-threaded targets (`rlib`), all C-ABI entrypoints acquire `NATIVE_DSP_LOCK`
///   to uphold *Rustonomicon* §3.2/§8.2 aliasing & `Sync` soundness!
struct SyncCell<T>(UnsafeCell<T>);

// SAFETY: On `wasm32` without threads, `AudioWorkletProcessor` executes on a single audio render thread.
// On native hosts (`cfg(not(all(target_arch = "wasm32", not(target_feature = "atomics"))))`),
// every C-ABI entrypoint serializes mutable access through `NATIVE_DSP_LOCK`.
unsafe impl<T> Sync for SyncCell<T> {}

#[cfg(not(all(target_arch = "wasm32", not(target_feature = "atomics"))))]
static NATIVE_DSP_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

#[repr(C, align(64))]
struct QuantumBuffer([f32; AUDIO_QUANTUM_FRAMES]);

#[repr(C, align(64))]
struct AlignedInbox([AudioCommandPacket; AUDIO_WASM_INBOX_CAPACITY]);

// All static buffers are strictly all-zero so they live in `.bss` (`SHT_NOBITS`, 0 bytes in `.wasm`)!
static DSP_INBOX: SyncCell<AlignedInbox> = SyncCell(UnsafeCell::new(AlignedInbox(
    [AudioCommandPacket::nop(); AUDIO_WASM_INBOX_CAPACITY],
)));
static DSP_TELEMETRY: SyncCell<AudioTelemetryLine> =
    SyncCell(UnsafeCell::new(AudioTelemetryLine::zeroed()));
static DSP_OUT_L: SyncCell<QuantumBuffer> =
    SyncCell(UnsafeCell::new(QuantumBuffer([0.0; AUDIO_QUANTUM_FRAMES])));
static DSP_OUT_R: SyncCell<QuantumBuffer> =
    SyncCell(UnsafeCell::new(QuantumBuffer([0.0; AUDIO_QUANTUM_FRAMES])));
static DSP_SAMPLE_SLAB: SyncCell<SampleSlab> =
    SyncCell(UnsafeCell::new(SampleSlab([0u8; DSP_SLAB_CAPACITY_BYTES])));
static DSP_ENGINE: SyncCell<DspEngine> = SyncCell(UnsafeCell::new(DspEngine::zeroed()));

#[cfg(target_arch = "wasm32")]
#[panic_handler]
fn panic(_info: &core::panic::PanicInfo) -> ! {
    core::arch::wasm32::unreachable()
}

/// Initializes the DSP engine, precomputes 3-elevation × 24-azimuth 32-tap MagLS HRTF kernels &
/// pairwise-prime FDN delay lengths, and populates the 8 built-in procedural SFX/VO/Music/Ambience assets.
#[no_mangle]
pub extern "C" fn dsp_init(sample_rate_hz: f32) {
    #[cfg(not(all(target_arch = "wasm32", not(target_feature = "atomics"))))]
    let _guard = NATIVE_DSP_LOCK.lock().unwrap_or_else(|e| e.into_inner());

    unsafe {
        (*DSP_TELEMETRY.0.get()).reset();
        (*DSP_OUT_L.0.get()).0.fill(0.0);
        (*DSP_OUT_R.0.get()).0.fill(0.0);
        let slab = &mut *DSP_SAMPLE_SLAB.0.get();
        let engine = &mut *DSP_ENGINE.0.get();
        engine.init(slab, sample_rate_hz);
    }
}

/// 64-byte aligned pointer to the `256`-packet (`8,192 B`) static command inbox.
#[no_mangle]
pub extern "C" fn dsp_inbox_ptr() -> *mut AudioCommandPacket {
    unsafe { (*DSP_INBOX.0.get()).0.as_mut_ptr() }
}

/// 64-byte aligned pointer to the `64 B` `AudioTelemetryLine`.
#[no_mangle]
pub extern "C" fn dsp_telemetry_ptr() -> *const AudioTelemetryLine {
    DSP_TELEMETRY.0.get()
}

/// 64-byte aligned pointer to the `128`-sample (`512 B`) Left output buffer.
#[no_mangle]
pub extern "C" fn dsp_out_l_ptr() -> *const f32 {
    unsafe { (*DSP_OUT_L.0.get()).0.as_ptr() }
}

/// 64-byte aligned pointer to the `128`-sample (`512 B`) Right output buffer.
#[no_mangle]
pub extern "C" fn dsp_out_r_ptr() -> *const f32 {
    unsafe { (*DSP_OUT_R.0.get()).0.as_ptr() }
}

/// 64-byte aligned base pointer to the `56.0 MiB` (`58,720,256 B`) static sample slab.
#[no_mangle]
pub extern "C" fn dsp_slab_ptr() -> *mut u8 {
    unsafe { (*DSP_SAMPLE_SLAB.0.get()).0.as_mut_ptr() }
}

/// Total capacity in bytes of the static sample slab (`58,720,256 B`).
#[no_mangle]
pub extern "C" fn dsp_slab_capacity_bytes() -> u32 {
    DSP_SLAB_CAPACITY_BYTES as u32
}

/// First free 64-byte-aligned byte offset inside `dsp_slab_ptr()` above the built-in procedural SFX bank.
#[no_mangle]
pub extern "C" fn dsp_user_slab_offset() -> u32 {
    #[cfg(not(all(target_arch = "wasm32", not(target_feature = "atomics"))))]
    let _guard = NATIVE_DSP_LOCK.lock().unwrap_or_else(|e| e.into_inner());

    unsafe { (*DSP_ENGINE.0.get()).assets.user_slab_offset }
}

/// Current active primary voice count (`0..=64`).
#[no_mangle]
pub extern "C" fn dsp_active_voice_count() -> u32 {
    #[cfg(not(all(target_arch = "wasm32", not(target_feature = "atomics"))))]
    let _guard = NATIVE_DSP_LOCK.lock().unwrap_or_else(|e| e.into_inner());

    unsafe { (*DSP_ENGINE.0.get()).count_active_primary_voices() }
}

/// Immediately registers an uploaded PCM/IMA-ADPCM asset directly on the worklet message thread
/// (ensures `CommitAsset` never drops when `AudioContext.state === 'suspended'` or inbox is full).
/// Returns `1` on success, `0` if rejected by bounds/alignment checks.
#[no_mangle]
pub extern "C" fn dsp_commit_asset_direct(
    asset_id: u32,
    slab_byte_offset: u32,
    sample_frames: u32,
    loop_start_frame: u32,
    loop_end_frame: u32,
    sample_rate_hz: u32,
    encoding_and_channels: u16,
) -> u32 {
    #[cfg(not(all(target_arch = "wasm32", not(target_feature = "atomics"))))]
    let _guard = NATIVE_DSP_LOCK.lock().unwrap_or_else(|e| e.into_inner());

    let meta = AudioAssetCommitPayload {
        slab_byte_offset,
        sample_frames,
        loop_start_frame,
        loop_end_frame,
        sample_rate_hz,
        encoding_and_channels,
        _reserved: 0,
    };
    unsafe {
        if (*DSP_ENGINE.0.get()).commit_asset_direct(asset_id, meta) {
            1
        } else {
            0
        }
    }
}

/// Increments the real-time underrun telemetry counter (called by worklet host on quantum budget
/// overrun or SPSC/Mode B inbox overflow).
#[no_mangle]
pub extern "C" fn dsp_report_underrun(delta: u32) {
    #[cfg(not(all(target_arch = "wasm32", not(target_feature = "atomics"))))]
    let _guard = NATIVE_DSP_LOCK.lock().unwrap_or_else(|e| e.into_inner());

    unsafe {
        let engine = &mut *DSP_ENGINE.0.get();
        engine.record_underrun(delta);
        (*DSP_TELEMETRY.0.get())
            .underrun_count
            .store(engine.underrun_count, Ordering::Relaxed);
    }
}

/// Executes one 128-sample Web Audio quantum (`2.666 ms` @ 48 kHz), draining `packet_count`
/// commands from `dsp_inbox_ptr()` and writing 4× true-peak brickwall-limited stereo PCM to `dsp_out_l/r_ptr()`.
#[no_mangle]
pub extern "C" fn dsp_process_quantum(packet_count: u32) {
    #[cfg(not(all(target_arch = "wasm32", not(target_feature = "atomics"))))]
    let _guard = NATIVE_DSP_LOCK.lock().unwrap_or_else(|e| e.into_inner());

    let truncated = (packet_count as usize) > AUDIO_WASM_INBOX_CAPACITY;
    let count = (packet_count as usize).min(AUDIO_WASM_INBOX_CAPACITY);
    unsafe {
        let inbox = core::slice::from_raw_parts((*DSP_INBOX.0.get()).0.as_ptr(), count);
        let slab = &*DSP_SAMPLE_SLAB.0.get();
        let out_l = &mut (*DSP_OUT_L.0.get()).0;
        let out_r = &mut (*DSP_OUT_R.0.get()).0;
        let telemetry = &*DSP_TELEMETRY.0.get();
        let engine = &mut *DSP_ENGINE.0.get();
        if truncated {
            engine.record_underrun(1);
        }
        engine.process_quantum(slab, inbox, out_l, out_r, telemetry);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::assets::{
        encode_ima_adpcm_block_64, ASSET_AMB_DECORRELATED_WIND, ASSET_MUSIC_COMBAT_STEM,
        ASSET_SFX_EXPLOSION, ASSET_SFX_RIFLE_SHOT, ASSET_VO_SYNTH_DIALOGUE, IMA_ADPCM_BLOCK_BYTES,
    };
    use crate::reverb_limiter::{HouseholderFdnReverb8, LIMITER_CEILING_LINEAR};
    use engine_abi::{
        pack_bus_and_flags, AudioAssetCommitPayload, AudioCommandPayload, AudioListenerRotPayload,
        AudioVoiceSpatialPayload, AUDIO_BUS_AMBIENCE, AUDIO_BUS_COMBAT, AUDIO_BUS_DIALOGUE,
        AUDIO_BUS_MUSIC, AUDIO_FMT_IMA_ADPCM, AUDIO_FMT_PCM_F32, AUDIO_OP_COMMIT_ASSET,
        AUDIO_OP_PLAY_VOICE, AUDIO_OP_SET_LISTENER_ROT, AUDIO_OP_STOP_VOICE,
        AUDIO_OP_UPDATE_VOICE_SPATIAL,
    };
    use std::sync::Mutex;

    static C_ABI_TEST_LOCK: Mutex<()> = Mutex::new(());

    #[allow(clippy::too_many_arguments)]
    fn make_play_packet(
        voice_id: u16,
        asset_id: u32,
        bus_id: u8,
        priority: u8,
        looping: bool,
        spatial_3d: bool,
        pos: [f32; 3],
        gain: f32,
        obs: f32,
        occ: f32,
        rev: f32,
    ) -> AudioCommandPacket {
        AudioCommandPacket {
            opcode: AUDIO_OP_PLAY_VOICE,
            bus_and_flags: pack_bus_and_flags(bus_id, priority, looping, spatial_3d),
            voice_id,
            asset_or_tick: asset_id,
            payload: AudioCommandPayload {
                voice: AudioVoiceSpatialPayload {
                    pos_xyz: pos,
                    gain_unorm16: (gain.clamp(0.0, 1.0) * 65535.0) as u16,
                    pitch_q8_8: 256,
                    obstruction_unorm16: (obs.clamp(0.0, 1.0) * 65535.0) as u16,
                    occlusion_unorm16: (occ.clamp(0.0, 1.0) * 65535.0) as u16,
                    reverb_send_unorm16: (rev.clamp(0.0, 1.0) * 65535.0) as u16,
                    fade_samples_u16: 32,
                },
            },
        }
    }

    #[test]
    fn dsp_c_abi_pointers_are_aligned_and_procedural_bank_ready() {
        let _guard = C_ABI_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        dsp_init(48_000.0);
        assert_eq!((dsp_inbox_ptr() as usize) % 64, 0);
        assert_eq!((dsp_telemetry_ptr() as usize) % 64, 0);
        assert_eq!((dsp_out_l_ptr() as usize) % 64, 0);
        assert_eq!((dsp_out_r_ptr() as usize) % 64, 0);
        assert_eq!((dsp_slab_ptr() as usize) % 64, 0);
        assert_eq!(dsp_slab_capacity_bytes(), 58_720_256);
        let user_off = dsp_user_slab_offset();
        assert!(user_off > 64_000 && user_off < 2_000_000);
        assert_eq!(user_off % 64, 0);
        dsp_process_quantum(0);
    }

    #[test]
    fn binaural_itd_ild_lateralizes_left_and_right_sources_correctly() {
        let _guard = C_ABI_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        dsp_init(48_000.0);
        let inbox = unsafe { core::slice::from_raw_parts_mut(dsp_inbox_ptr(), 4) };
        inbox[0] = make_play_packet(
            1,
            ASSET_SFX_RIFLE_SHOT,
            AUDIO_BUS_COMBAT,
            4,
            false,
            true,
            [-4.0, 0.0, -1.0],
            1.0,
            0.0,
            0.0,
            0.0,
        );
        dsp_process_quantum(1);

        let mut energy_l = 0.0f32;
        let mut energy_r = 0.0f32;
        for _ in 0..6 {
            let out_l = unsafe { core::slice::from_raw_parts(dsp_out_l_ptr(), 128) };
            let out_r = unsafe { core::slice::from_raw_parts(dsp_out_r_ptr(), 128) };
            for i in 0..128 {
                energy_l += out_l[i] * out_l[i];
                energy_r += out_r[i] * out_r[i];
            }
            dsp_process_quantum(0);
        }
        assert!(
            energy_l > energy_r * 2.5,
            "Left emitter must produce significantly higher energy in Left ear: L={energy_l}, R={energy_r}"
        );
        assert!(
            energy_r > 0.001,
            "Contralateral right ear must retain non-zero diffracted energy (bounded ILD floor): R={energy_r}"
        );

        dsp_init(48_000.0);
        let inbox2 = unsafe { core::slice::from_raw_parts_mut(dsp_inbox_ptr(), 4) };
        inbox2[0] = make_play_packet(
            2,
            ASSET_SFX_RIFLE_SHOT,
            AUDIO_BUS_COMBAT,
            4,
            false,
            true,
            [4.0, 0.0, -1.0],
            1.0,
            0.0,
            0.0,
            0.0,
        );
        dsp_process_quantum(1);
        let mut right_el = 0.0f32;
        let mut right_er = 0.0f32;
        for _ in 0..6 {
            let out_l = unsafe { core::slice::from_raw_parts(dsp_out_l_ptr(), 128) };
            let out_r = unsafe { core::slice::from_raw_parts(dsp_out_r_ptr(), 128) };
            for i in 0..128 {
                right_el += out_l[i] * out_l[i];
                right_er += out_r[i] * out_r[i];
            }
            dsp_process_quantum(0);
        }
        assert!(
            right_er > right_el * 2.5,
            "Right emitter must produce significantly higher energy in Right ear: L={right_el}, R={right_er}"
        );
        assert!(
            right_el > 0.001,
            "Contralateral left ear must retain non-zero diffracted energy: L={right_el}"
        );
    }

    #[test]
    fn series_top8_hrtf_preserves_woodworth_itd_without_zero_delay_pre_echo() {
        let _guard = C_ABI_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        dsp_init(48_000.0);
        let off = dsp_user_slab_offset();
        let frames = 256u32;
        unsafe {
            let dst = core::slice::from_raw_parts_mut(
                dsp_slab_ptr().add(off as usize) as *mut f32,
                frames as usize,
            );
            dst.fill(0.0);
            dst[20] = 1.0; // Unit impulse after 16-sample attack ramp
        }
        assert_eq!(
            dsp_commit_asset_direct(
                10,
                off,
                frames,
                0,
                0,
                48_000,
                1 | ((AUDIO_FMT_PCM_F32 as u16) << 4) | (0xFF << 8),
            ),
            1
        );

        let inbox = unsafe { core::slice::from_raw_parts_mut(dsp_inbox_ptr(), 1) };
        // Single priority-5 voice at -45 deg Left (`x = -4, z = -4`) -> guaranteed Top-8 HRTF!
        // Expected Woodworth ITD = (0.0875 / 343.0) * (0.7071 + 0.7854) * 48000 = 18.27 samples.
        let mut p = make_play_packet(
            1,
            10,
            AUDIO_BUS_COMBAT,
            5,
            false,
            true,
            [-4.0, 0.0, -4.0],
            1.0,
            0.0,
            0.0,
            0.0,
        );
        p.payload.voice.fade_samples_u16 = 16;
        inbox[0] = p;
        dsp_process_quantum(1);
        let mut cap_l = Vec::with_capacity(256);
        let mut cap_r = Vec::with_capacity(256);
        cap_l.extend_from_slice(unsafe { core::slice::from_raw_parts(dsp_out_l_ptr(), 128) });
        cap_r.extend_from_slice(unsafe { core::slice::from_raw_parts(dsp_out_r_ptr(), 128) });
        dsp_process_quantum(0);
        cap_l.extend_from_slice(unsafe { core::slice::from_raw_parts(dsp_out_l_ptr(), 128) });
        cap_r.extend_from_slice(unsafe { core::slice::from_raw_parts(dsp_out_r_ptr(), 128) });

        let first_l = cap_l
            .iter()
            .position(|v| v.abs() > 1.0e-4)
            .expect("Left ear must receive impulse");
        let first_r = cap_r
            .iter()
            .position(|v| v.abs() > 1.0e-4)
            .expect("Right ear must receive ITD-delayed impulse");
        let onset_itd = first_r as i32 - first_l as i32;
        assert!(
            (14..=22).contains(&onset_itd),
            "Top-8 HRTF at -45 deg must preserve ~18-sample Woodworth onset ITD with zero t=0 pre-echo! got first_l={first_l}, first_r={first_r}, onset_itd={onset_itd}"
        );
    }

    #[test]
    fn hard_90_deg_preserves_contralateral_ear_and_overhead_zenith_is_symmetric() {
        let _guard = C_ABI_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        // 1. Exact -90 deg Left (`[-4, 0, 0]`): contralateral Right ear must NOT be muted to 0.0!
        dsp_init(48_000.0);
        let inbox = unsafe { core::slice::from_raw_parts_mut(dsp_inbox_ptr(), 1) };
        inbox[0] = make_play_packet(
            1,
            ASSET_SFX_RIFLE_SHOT,
            AUDIO_BUS_COMBAT,
            5,
            false,
            true,
            [-4.0, 0.0, 0.0],
            1.0,
            0.0,
            0.0,
            0.0,
        );
        dsp_process_quantum(1);
        let mut e_l = 0.0f32;
        let mut e_r = 0.0f32;
        for _ in 0..8 {
            let ol = unsafe { core::slice::from_raw_parts(dsp_out_l_ptr(), 128) };
            let or = unsafe { core::slice::from_raw_parts(dsp_out_r_ptr(), 128) };
            for i in 0..128 {
                e_l += ol[i] * ol[i];
                e_r += or[i] * or[i];
            }
            dsp_process_quantum(0);
        }
        assert!(e_l > e_r * 3.0, "Left ear should dominate at -90 deg");
        assert!(
            e_r > 0.001,
            "Contralateral right ear must stay audible (>0) at -90 deg, got {e_r}"
        );

        // 2. Overhead pole (`[0.05, 10.0, 0.0]`): near-symmetric L ≈ R (no zenith hard-pan flip!)
        dsp_init(48_000.0);
        let inbox2 = unsafe { core::slice::from_raw_parts_mut(dsp_inbox_ptr(), 1) };
        inbox2[0] = make_play_packet(
            2,
            ASSET_SFX_RIFLE_SHOT,
            AUDIO_BUS_COMBAT,
            5,
            false,
            true,
            [0.05, 10.0, 0.0],
            1.0,
            0.0,
            0.0,
            0.0,
        );
        dsp_process_quantum(1);
        let mut ov_l = 0.0f32;
        let mut ov_r = 0.0f32;
        for _ in 0..8 {
            let ol = unsafe { core::slice::from_raw_parts(dsp_out_l_ptr(), 128) };
            let or = unsafe { core::slice::from_raw_parts(dsp_out_r_ptr(), 128) };
            for i in 0..128 {
                ov_l += ol[i] * ol[i];
                ov_r += or[i] * or[i];
            }
            dsp_process_quantum(0);
        }
        let ratio = ov_r / ov_l.max(1.0e-12);
        assert!(
            (0.90..=1.12).contains(&ratio),
            "Overhead [0.05, 10, 0] must be nearly symmetric L ≈ R (not pole-flipped!), got ratio={ratio} (L={ov_l}, R={ov_r})"
        );
    }

    #[test]
    fn nan_and_inf_in_uploaded_f32_pcm_never_poison_healthy_voices() {
        let _guard = C_ABI_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        dsp_init(48_000.0);
        let bad_off = dsp_user_slab_offset();
        let good_off = bad_off + 2048;
        unsafe {
            let bad = core::slice::from_raw_parts_mut(
                dsp_slab_ptr().add(bad_off as usize) as *mut f32,
                256,
            );
            bad.fill(0.0);
            bad[32] = f32::NAN;
            bad[33] = f32::INFINITY;
            bad[34] = f32::NEG_INFINITY;

            let good = core::slice::from_raw_parts_mut(
                dsp_slab_ptr().add(good_off as usize) as *mut f32,
                256,
            );
            good.fill(0.5);
        }
        let enc = 1 | ((AUDIO_FMT_PCM_F32 as u16) << 4) | (0xFF << 8);
        assert_eq!(
            dsp_commit_asset_direct(20, bad_off, 256, 0, 0, 48_000, enc),
            1
        );
        assert_eq!(
            dsp_commit_asset_direct(21, good_off, 256, 0, 0, 48_000, enc),
            1
        );

        let inbox = unsafe { core::slice::from_raw_parts_mut(dsp_inbox_ptr(), 2) };
        let mut p_bad = make_play_packet(
            1,
            20,
            AUDIO_BUS_COMBAT,
            4,
            false,
            true,
            [0.0, 0.0, -1.0],
            1.0,
            0.0,
            0.0,
            0.0,
        );
        let mut p_good = make_play_packet(
            2,
            21,
            AUDIO_BUS_COMBAT,
            4,
            false,
            false,
            [0.0; 3],
            0.5,
            0.0,
            0.0,
            0.0,
        );
        p_bad.payload.voice.fade_samples_u16 = 16;
        p_good.payload.voice.fade_samples_u16 = 16;
        inbox[0] = p_bad;
        inbox[1] = p_good;

        dsp_process_quantum(2);
        let mut cap = Vec::with_capacity(256);
        cap.extend_from_slice(unsafe { core::slice::from_raw_parts(dsp_out_l_ptr(), 128) });
        dsp_process_quantum(0);
        cap.extend_from_slice(unsafe { core::slice::from_raw_parts(dsp_out_l_ptr(), 128) });

        // Healthy 0.5*0.5 = 0.25 carrier (delayed by 72 limiter lookahead samples) must stay ~0.25 at samples 100..130!
        for (idx, &s) in cap[100..130].iter().enumerate() {
            assert!(
                s.is_finite() && (s - 0.25).abs() < 0.02,
                "Healthy carrier poisoned at sample {}: got {s}",
                100 + idx
            );
        }
    }

    #[test]
    fn limiter_catches_fs4_inter_sample_overs_and_has_zero_soft_knee_boost_ripple() {
        let _guard = C_ABI_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        // 1. `fs/4` alternating wave `[+0.95, +0.95, -0.95, -0.95]` (analog true peak = 0.95 * sqrt(2) = 1.3435)
        dsp_init(48_000.0);
        let off = dsp_user_slab_offset();
        unsafe {
            let dst =
                core::slice::from_raw_parts_mut(dsp_slab_ptr().add(off as usize) as *mut f32, 1024);
            for (i, sample) in dst.iter_mut().enumerate() {
                *sample = if (i & 2) == 0 { 0.95 } else { -0.95 };
            }
        }
        let enc = 1 | ((AUDIO_FMT_PCM_F32 as u16) << 4) | (0xFF << 8);
        assert_eq!(dsp_commit_asset_direct(30, off, 1024, 0, 0, 48_000, enc), 1);
        let inbox = unsafe { core::slice::from_raw_parts_mut(dsp_inbox_ptr(), 1) };
        let mut p = make_play_packet(
            1,
            30,
            AUDIO_BUS_COMBAT,
            4,
            false,
            false,
            [0.0; 3],
            1.0,
            0.0,
            0.0,
            0.0,
        );
        p.payload.voice.fade_samples_u16 = 16;
        inbox[0] = p;
        dsp_process_quantum(1);
        dsp_process_quantum(0);
        dsp_process_quantum(0);
        let out_l = unsafe { core::slice::from_raw_parts(dsp_out_l_ptr(), 128) };
        let steady_peak = out_l[32..96].iter().fold(0.0f32, |m, &v| m.max(v.abs()));
        let analog_true_peak = steady_peak * core::f32::consts::SQRT_2;
        assert!(
            analog_true_peak <= LIMITER_CEILING_LINEAR + 0.005,
            "4x true-peak limiter must hold fs/4 analog true peak <= -0.30 dBTP ({LIMITER_CEILING_LINEAR}), got {analog_true_peak}"
        );

        // 2. Steady 0.80 DC input in soft knee (`[-3.0 .. -1.3 dBFS]`): gain must NEVER exceed 1.0!
        dsp_init(48_000.0);
        let off2 = dsp_user_slab_offset();
        unsafe {
            let dst = core::slice::from_raw_parts_mut(
                dsp_slab_ptr().add(off2 as usize) as *mut f32,
                1024,
            );
            dst.fill(0.80);
        }
        assert_eq!(
            dsp_commit_asset_direct(31, off2, 1024, 0, 0, 48_000, enc),
            1
        );
        let inbox2 = unsafe { core::slice::from_raw_parts_mut(dsp_inbox_ptr(), 1) };
        let mut p2 = make_play_packet(
            2,
            31,
            AUDIO_BUS_COMBAT,
            4,
            false,
            false,
            [0.0; 3],
            1.0,
            0.0,
            0.0,
            0.0,
        );
        p2.payload.voice.fade_samples_u16 = 16;
        inbox2[0] = p2;
        dsp_process_quantum(1);
        let mut max_dc_out = 0.0f32;
        for _ in 0..5 {
            dsp_process_quantum(0);
            let ol = unsafe { core::slice::from_raw_parts(dsp_out_l_ptr(), 128) };
            for &s in ol {
                max_dc_out = max_dc_out.max(s.abs());
            }
        }
        assert!(
            max_dc_out <= 0.80 + 1.0e-5,
            "Soft-knee limiter must never boost above unity gain: in=0.80, got max_out={max_dc_out}"
        );
    }

    #[test]
    fn fdn_reverb_damping_is_sample_rate_invariant_prime_scaled_and_dc_blocked() {
        // 1. Verify pairwise-coprime prime delay scaling across 44.1 / 48 / 96 kHz
        for &sr in &[44_100.0f32, 48_000.0, 96_000.0] {
            let mut rev = HouseholderFdnReverb8::zeroed();
            rev.init(sr);
            let d = rev.delay_lengths();
            for i in 0..8 {
                for j in (i + 1)..8 {
                    let (mut a, mut b) = (d[i], d[j]);
                    while b != 0 {
                        let t = a % b;
                        a = b;
                        b = t;
                    }
                    assert_eq!(
                        a, 1,
                        "FDN delays must be pairwise coprime at {sr} Hz: {d:?}"
                    );
                }
            }
        }

        // 2. Verify 8 kHz HF damping consistency across 44.1 / 48 / 96 kHz (within 3.5 dB instead of 25 dB!)
        let measure_8k_db = |sr: f32| -> f32 {
            let mut rev = HouseholderFdnReverb8::zeroed();
            rev.init(sr);
            let mut send = [0.0f32; 128];
            let mut wl = [0.0f32; 128];
            let mut wr = [0.0f32; 128];
            let burst_q = ((0.05 * sr) / 128.0) as usize;
            let mut sample_idx = 0usize;
            for _ in 0..burst_q {
                for s in &mut send {
                    *s = crate::math::fast_sin(
                        core::f32::consts::TAU * 8_000.0 * (sample_idx as f32 / sr),
                    );
                    sample_idx += 1;
                }
                rev.process_quantum_128(&send, &mut wl, &mut wr);
            }
            send.fill(0.0);
            let skip_q = ((0.30 * sr) / 128.0) as usize;
            for _ in 0..skip_q {
                rev.process_quantum_128(&send, &mut wl, &mut wr);
            }
            let meas_q = ((0.10 * sr) / 128.0).max(4.0) as usize;
            let mut energy = 0.0f32;
            let mut count = 0usize;
            for _ in 0..meas_q {
                rev.process_quantum_128(&send, &mut wl, &mut wr);
                for &s in &wl {
                    energy += s * s;
                    count += 1;
                }
            }
            crate::math::linear_to_db(crate::math::fast_sqrt(energy / (count as f32)) + 1.0e-12)
        };
        let db_44 = measure_8k_db(44_100.0);
        let db_48 = measure_8k_db(48_000.0);
        let db_96 = measure_8k_db(96_000.0);
        assert!(
            (db_48 - db_44).abs() < 3.5 && (db_96 - db_48).abs() < 3.5,
            "FDN 8 kHz damping must stay consistent across 44.1/48/96 kHz: 44.1k={db_44:.2}dB, 48k={db_48:.2}dB, 96k={db_96:.2}dB"
        );

        // 3. Verify 30 Hz input + output DC blockers eliminate steady-state DC excitation (>98 dB rejection)
        let mut rev_dc = HouseholderFdnReverb8::zeroed();
        rev_dc.init(48_000.0);
        let send_dc = [0.8f32; 128];
        let mut wl = [0.0f32; 128];
        let mut wr = [0.0f32; 128];
        for _ in 0..800 {
            rev_dc.process_quantum_128(&send_dc, &mut wl, &mut wr);
        }
        let max_steady_dc = wl.iter().fold(0.0f32, |m, &s| m.max(s.abs()));
        assert!(
            max_steady_dc < 1.0e-4,
            "FDN DC blockers must suppress steady-state 0.8 DC input to < 1e-4 (-80 dBFS), got {max_steady_dc:e}"
        );
    }

    #[test]
    fn ima_adpcm_block_cache_round_trips_and_decodes_cleanly() {
        let _guard = C_ABI_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        dsp_init(48_000.0);
        let off = dsp_user_slab_offset();
        let num_blocks = 8usize;
        let total_frames = (num_blocks * 64) as u32;
        let mut src_pcm = vec![0i16; total_frames as usize];
        for (i, sample) in src_pcm.iter_mut().enumerate() {
            let v = crate::math::fast_sin(core::f32::consts::TAU * 660.0 * (i as f32 / 48_000.0));
            *sample = (v * 24_000.0) as i16;
        }
        unsafe {
            let slab_bytes = core::slice::from_raw_parts_mut(
                dsp_slab_ptr().add(off as usize),
                num_blocks * IMA_ADPCM_BLOCK_BYTES,
            );
            for b in 0..num_blocks {
                let mut blk = [0u8; IMA_ADPCM_BLOCK_BYTES];
                encode_ima_adpcm_block_64(&src_pcm[b * 64..(b + 1) * 64], &mut blk);
                slab_bytes[b * IMA_ADPCM_BLOCK_BYTES..(b + 1) * IMA_ADPCM_BLOCK_BYTES]
                    .copy_from_slice(&blk);
            }
        }
        let enc = 1 | ((AUDIO_FMT_IMA_ADPCM as u16) << 4) | (0xFF << 8);
        assert_eq!(
            dsp_commit_asset_direct(50, off, total_frames, 0, 0, 48_000, enc),
            1
        );

        let inbox = unsafe { core::slice::from_raw_parts_mut(dsp_inbox_ptr(), 1) };
        let mut p = make_play_packet(
            1,
            50,
            AUDIO_BUS_COMBAT,
            4,
            false,
            false,
            [0.0; 3],
            1.0,
            0.0,
            0.0,
            0.0,
        );
        p.payload.voice.fade_samples_u16 = 16;
        inbox[0] = p;
        dsp_process_quantum(1);
        dsp_process_quantum(0);
        let ol = unsafe { core::slice::from_raw_parts(dsp_out_l_ptr(), 128) };
        let rms: f32 = crate::math::fast_sqrt(ol.iter().map(|s| s * s).sum::<f32>() / 128.0);
        assert!(
            rms > 0.35 && rms < 0.75,
            "Decoded IMA-ADPCM 660 Hz sine must match source RMS (~0.52), got {rms}"
        );
    }

    #[test]
    fn steal_fade_uses_full_8ms_even_when_incoming_voice_has_short_attack_fade() {
        let _guard = C_ABI_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        dsp_init(48_000.0);
        let off = dsp_user_slab_offset();
        unsafe {
            let dc =
                core::slice::from_raw_parts_mut(dsp_slab_ptr().add(off as usize) as *mut f32, 4096);
            dc.fill(0.5);
        }
        let sil_off = off + 20_000;
        unsafe {
            let sil = core::slice::from_raw_parts_mut(
                dsp_slab_ptr().add(sil_off as usize) as *mut f32,
                4096,
            );
            sil.fill(0.0);
        }
        let enc = 1 | ((AUDIO_FMT_PCM_F32 as u16) << 4) | (0xFF << 8);
        assert_eq!(dsp_commit_asset_direct(60, off, 4096, 0, 0, 48_000, enc), 1);
        assert_eq!(
            dsp_commit_asset_direct(61, sil_off, 4096, 0, 0, 48_000, enc),
            1
        );

        // Start voice 1 playing 0.5 DC carrier
        let inbox = unsafe { core::slice::from_raw_parts_mut(dsp_inbox_ptr(), 1) };
        let mut p1 = make_play_packet(
            1,
            60,
            AUDIO_BUS_COMBAT,
            4,
            true,
            false,
            [0.0; 3],
            1.0,
            0.0,
            0.0,
            0.0,
        );
        p1.payload.voice.fade_samples_u16 = 16;
        inbox[0] = p1;
        dsp_process_quantum(1);
        dsp_process_quantum(0); // Now voice 1 is at steady env=1.0

        // Re-trigger SAME voice_id=1 with SILENT asset and short 64-sample attack fade!
        // The old voice must migrate to a shadow lane fading out over 384 samples (8 ms = 3 quanta),
        // NOT truncated to 64 samples!
        let inbox2 = unsafe { core::slice::from_raw_parts_mut(dsp_inbox_ptr(), 1) };
        let mut p2 = make_play_packet(
            1,
            61,
            AUDIO_BUS_COMBAT,
            4,
            true,
            false,
            [0.0; 3],
            1.0,
            0.0,
            0.0,
            0.0,
        );
        p2.payload.voice.fade_samples_u16 = 64;
        inbox2[0] = p2;
        dsp_process_quantum(1); // samples 0..128 of fade-out (plus 72-sample limiter lookahead)
        dsp_process_quantum(0); // samples 128..256 of fade-out -> MUST STILL BE NON-ZERO!
        let ol = unsafe { core::slice::from_raw_parts(dsp_out_l_ptr(), 128) };
        // At quantum 2 sample 120 (fade sample ~176 out of 384), shadow amplitude ≈ 0.5 * (1 - 176/384) ≈ 0.27!
        assert!(
            ol[120] > 0.15,
            "Stolen voice must still be smoothly fading at ~3.7 ms (full 8.0 ms steal-fade, not 64-sample cut!): got {}",
            ol[120]
        );
    }

    #[test]
    fn obstruction_preserves_reverb_while_occlusion_cuts_both_direct_and_reverb() {
        let _guard = C_ABI_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let run_case = |obs: f32, occ: f32| -> f32 {
            dsp_init(48_000.0);
            let inbox = unsafe { core::slice::from_raw_parts_mut(dsp_inbox_ptr(), 2) };
            inbox[0] = make_play_packet(
                10,
                ASSET_SFX_RIFLE_SHOT,
                AUDIO_BUS_COMBAT,
                4,
                false,
                true,
                [0.0, 0.0, -3.0],
                1.0,
                obs,
                occ,
                0.7,
            );
            dsp_process_quantum(1);
            let mut total_e = 0.0f32;
            for _ in 0..16 {
                let out_l = unsafe { core::slice::from_raw_parts(dsp_out_l_ptr(), 128) };
                let out_r = unsafe { core::slice::from_raw_parts(dsp_out_r_ptr(), 128) };
                for i in 0..128 {
                    total_e += out_l[i] * out_l[i] + out_r[i] * out_r[i];
                }
                dsp_process_quantum(0);
            }
            total_e
        };

        let e_open = run_case(0.0, 0.0);
        let e_obstructed = run_case(1.0, 0.0);
        let e_occluded = run_case(0.0, 1.0);

        assert!(
            e_open > e_obstructed,
            "Obstruction must attenuate HF/direct energy"
        );
        assert!(
            e_obstructed > e_occluded * 3.0,
            "Full occlusion must attenuate direct + reverb far more than obstruction: obs={e_obstructed}, occ={e_occluded}"
        );
    }

    #[test]
    fn voice_stealing_64_plus_8_shadow_fades_and_brickwall_limiter_never_clip() {
        let _guard = C_ABI_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        dsp_init(48_000.0);
        let inbox = unsafe { core::slice::from_raw_parts_mut(dsp_inbox_ptr(), 80) };
        for (i, slot) in inbox.iter_mut().enumerate() {
            let pri = ((i % 6) as u8).min(5);
            let asset = if i % 2 == 0 {
                ASSET_SFX_EXPLOSION
            } else {
                ASSET_SFX_RIFLE_SHOT
            };
            *slot = make_play_packet(
                (i as u16) + 1,
                asset,
                AUDIO_BUS_COMBAT,
                pri,
                false,
                true,
                [((i as f32) - 40.0) * 0.2, 0.0, -2.0],
                1.0,
                0.1,
                0.0,
                0.5,
            );
        }
        dsp_process_quantum(80);
        assert_eq!(dsp_active_voice_count(), 64);

        let mut max_abs = 0.0f32;
        for q in 0..40 {
            if q == 5 {
                let ib = unsafe { core::slice::from_raw_parts_mut(dsp_inbox_ptr(), 3) };
                ib[0] = make_play_packet(
                    500,
                    ASSET_VO_SYNTH_DIALOGUE,
                    AUDIO_BUS_DIALOGUE,
                    5,
                    false,
                    false,
                    [0.0, 0.0, -1.0],
                    1.0,
                    0.0,
                    0.0,
                    0.0,
                );
                ib[1] = make_play_packet(
                    501,
                    ASSET_MUSIC_COMBAT_STEM,
                    AUDIO_BUS_MUSIC,
                    2,
                    true,
                    false,
                    [0.0; 3],
                    0.9,
                    0.0,
                    0.0,
                    0.0,
                );
                ib[2] = make_play_packet(
                    502,
                    ASSET_AMB_DECORRELATED_WIND,
                    AUDIO_BUS_AMBIENCE,
                    0,
                    true,
                    false,
                    [0.0; 3],
                    0.8,
                    0.0,
                    0.0,
                    0.0,
                );
                dsp_process_quantum(3);
            } else {
                dsp_process_quantum(0);
            }

            let out_l = unsafe { core::slice::from_raw_parts(dsp_out_l_ptr(), 128) };
            let out_r = unsafe { core::slice::from_raw_parts(dsp_out_r_ptr(), 128) };
            for i in 0..128 {
                assert!(
                    out_l[i].is_finite() && out_r[i].is_finite(),
                    "Output must never be NaN/Inf"
                );
                max_abs = max_abs.max(out_l[i].abs()).max(out_r[i].abs());
            }
        }
        assert!(
            max_abs > 0.25 && max_abs <= LIMITER_CEILING_LINEAR + 1.0e-5,
            "Brickwall limiter must hold 80-voice overload at <= -0.30 dBFS ({LIMITER_CEILING_LINEAR}), got {max_abs}"
        );
    }

    #[test]
    fn commit_asset_opcode7_plays_uploaded_pcm_and_flushes_subnormal_tails() {
        let _guard = C_ABI_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        dsp_init(48_000.0);
        let user_off = dsp_user_slab_offset();
        let frames = 512u32;
        unsafe {
            let dst = core::slice::from_raw_parts_mut(
                dsp_slab_ptr().add(user_off as usize) as *mut f32,
                frames as usize,
            );
            for (i, sample) in dst.iter_mut().enumerate() {
                *sample =
                    crate::math::fast_sin(core::f32::consts::TAU * 440.0 * (i as f32 / 48_000.0))
                        * 0.8;
            }
        }

        let inbox = unsafe { core::slice::from_raw_parts_mut(dsp_inbox_ptr(), 4) };
        inbox[0] = AudioCommandPacket {
            opcode: AUDIO_OP_COMMIT_ASSET,
            bus_and_flags: 0,
            voice_id: 0,
            asset_or_tick: 42,
            payload: AudioCommandPayload {
                asset_commit: AudioAssetCommitPayload {
                    slab_byte_offset: user_off,
                    sample_frames: frames,
                    loop_start_frame: 0,
                    loop_end_frame: 0,
                    sample_rate_hz: 48_000,
                    encoding_and_channels: 1 | ((AUDIO_FMT_PCM_F32 as u16) << 4) | (0xFF << 8),
                    _reserved: 0,
                },
            },
        };
        inbox[1] = make_play_packet(
            99,
            42,
            AUDIO_BUS_COMBAT,
            4,
            false,
            true,
            [1.0, 0.0, -2.0],
            1.0,
            0.4,
            0.5,
            0.6,
        );
        inbox[2] = AudioCommandPacket {
            opcode: AUDIO_OP_SET_LISTENER_ROT,
            bus_and_flags: 0,
            voice_id: 0,
            asset_or_tick: 1,
            payload: AudioCommandPayload {
                rot: AudioListenerRotPayload {
                    quat_xyzw: [0.0, 0.258819, 0.0, 0.9659258],
                    _reserved: [0; 4],
                },
            },
        };
        inbox[3] = AudioCommandPacket {
            opcode: AUDIO_OP_UPDATE_VOICE_SPATIAL,
            bus_and_flags: 0,
            voice_id: 99,
            asset_or_tick: 2,
            payload: inbox[1].payload,
        };
        dsp_process_quantum(4);

        let out_l = unsafe { core::slice::from_raw_parts(dsp_out_l_ptr(), 128) };
        let rms: f32 = out_l.iter().map(|s| s * s).sum();
        assert!(
            rms > 1.0e-5,
            "Uploaded CommitAsset #42 must render non-zero audio"
        );

        let ib = unsafe { core::slice::from_raw_parts_mut(dsp_inbox_ptr(), 1) };
        ib[0] = AudioCommandPacket {
            opcode: AUDIO_OP_STOP_VOICE,
            bus_and_flags: 0,
            voice_id: 99,
            asset_or_tick: 0,
            payload: inbox[1].payload,
        };
        dsp_process_quantum(1);
        for _ in 0..400 {
            dsp_process_quantum(0);
            let ol = unsafe { core::slice::from_raw_parts(dsp_out_l_ptr(), 128) };
            for &s in ol {
                assert!(
                    s == 0.0 || s.abs() >= f32::MIN_POSITIVE,
                    "Subnormal float leaked to output: {s:e}"
                );
            }
        }
    }
}
