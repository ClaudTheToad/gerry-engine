//! `#![no_std]` Zero-Glue Raw C-ABI AudioWorklet 3D Spatial & Psychoacoustic Wasm DSP Engine
//! (`crates/gerry-audio-dsp`).
//!
//! - Zero `wasm-bindgen`, zero `std`/`alloc`, zero JS imports: instantiates synchronously inside
//!   `AudioWorkletProcessor` via `new WebAssembly.Instance(dspModule, {})`.
//! - Fixed `64.0 MiB` linear memory (`1,024` pages, `0` `memory.grow()`), `56.0 MiB` static `.bss` sample slab.
//! - Native `8_000..=192_000 Hz` sample-rate support (`16 kHz` Bluetooth HFP through `192 kHz` pro DACs).
//! - `16 + 2` `F32x4` `simd128` SoA voice batches (`64` active + `8` `8.0 ms` click-free steal-fade lanes).
//! - 8×16-sample sub-quantum control loop with dirty-gated Cytomic Trapezoidal SVF (Obstruction
//!   `800–1500 Hz` pre-SVF reverb vs Occlusion `<= 500 Hz` muffled reverb), zero-subnormal smoother &
//!   FDN flushing, unified 4-point cubic Lagrange FIR Woodworth ITD + Duplex-Theory ILD +
//!   audibility-ranked Top-8 continuous $C^1$ direct $O(1)$ 3-biquad Minimum-Phase Cytomic HRIR,
//!   5-bus + dedicated Master mixer with SR-invariant `10 ms` exponential faders, `2.4 kHz` spectral
//!   notch and sample-accurate ducked reverb sends, 8-line Jot proportional-damped Householder FDN
//!   stereo reverb with cubic Lagrange LFO modulation & 30 Hz DC blocker, and `1.5 ms` $O(1)$
//!   sliding-max ITU-R BS.1770-4 Annex 2 adaptive (`4×`/`2×`/`1×`) true-peak lookahead brickwall limiter.

#![cfg_attr(all(target_arch = "wasm32", not(test)), no_std)]
#![deny(clippy::undocumented_unsafe_blocks)]

pub mod assets;
pub mod math;
pub mod reverb_limiter;
pub mod simd;
pub mod spatial;
pub mod svf;
pub mod voices;

use assets::{SampleSlab, DSP_SLAB_CAPACITY_BYTES};
use gerry_abi::{AudioAssetCommitPayload, AudioCommandPacket, AudioTelemetryLine};
use voices::DspEngine;

pub const AUDIO_QUANTUM_FRAMES: usize = 128;

/// Required fixed Wasm linear memory pages (`64 KiB` per page):
/// - Default (`full`): `1,024` pages (`64.0 MiB`).
/// - `slab-mib-16` (`lite`): `320` pages (`20.0 MiB` covering the `16 MiB` sample slab + `.bss` engine + stack).
#[cfg(not(feature = "slab-mib-16"))]
pub const DSP_WASM_MEMORY_PAGES: u32 = gerry_abi::AUDIO_WASM_MEMORY_PAGES;
#[cfg(feature = "slab-mib-16")]
pub const DSP_WASM_MEMORY_PAGES: u32 = 320;

#[cfg(feature = "encoder")]
pub use assets::{encode_ima_adpcm_block_64, IMA_ADPCM_BLOCK_BYTES, IMA_ADPCM_BLOCK_FRAMES};

#[cfg(not(target_arch = "wasm32"))]
#[inline]
unsafe fn alloc_zeroed_box<T>() -> Box<T> {
    let layout = core::alloc::Layout::new::<T>();
    assert!(layout.size() > 0, "zero-sized allocation unsupported");
    // SAFETY: Caller guarantees all-zero bytes form a valid bit representation for `T`,
    // and any sentinel values are initialized via `init()` before observation.
    let ptr = unsafe { std::alloc::alloc_zeroed(layout) as *mut T };
    if ptr.is_null() {
        std::alloc::handle_alloc_error(layout);
    }
    // SAFETY: `ptr` is non-null, properly aligned for `T`, and allocated via global allocator with `Layout::new::<T>()`.
    unsafe { Box::from_raw(ptr) }
}

/// Safe, zero-global-static heap-owned DSP instance for native Rust engines & desktop consumers.
#[cfg(not(target_arch = "wasm32"))]
pub struct AudioDsp {
    slab: Box<SampleSlab>,
    engine: Box<DspEngine>,
    out_l: [f32; AUDIO_QUANTUM_FRAMES],
    out_r: [f32; AUDIO_QUANTUM_FRAMES],
    telemetry: AudioTelemetryLine,
}

#[cfg(not(target_arch = "wasm32"))]
impl AudioDsp {
    /// Creates and initializes a standalone heap-allocated DSP engine at `sample_rate_hz`.
    pub fn new(sample_rate_hz: f32) -> Self {
        // SAFETY: `SampleSlab` (`[u8; N]`) is valid when all-zero.
        let mut slab: Box<SampleSlab> = unsafe { alloc_zeroed_box() };
        // SAFETY: `DspEngine::zeroed()` proves zero bit pattern validity for all fields of `DspEngine`,
        // followed immediately by `engine.init(...)`.
        let mut engine: Box<DspEngine> = unsafe { alloc_zeroed_box() };
        let telemetry = AudioTelemetryLine::zeroed();
        telemetry.reset();
        engine.init(&mut slab, sample_rate_hz);
        Self {
            slab,
            engine,
            out_l: [0.0; AUDIO_QUANTUM_FRAMES],
            out_r: [0.0; AUDIO_QUANTUM_FRAMES],
            telemetry,
        }
    }

    /// Re-initializes the DSP state at `sample_rate_hz`.
    pub fn reset(&mut self, sample_rate_hz: f32) {
        self.telemetry.reset();
        self.out_l.fill(0.0);
        self.out_r.fill(0.0);
        self.engine.init(&mut self.slab, sample_rate_hz);
    }

    #[inline]
    pub const fn abi_version() -> u32 {
        gerry_abi::DSP_ABI_VERSION
    }

    #[inline]
    pub const fn abi_layout_hash_lo() -> u32 {
        gerry_abi::DSP_ABI_LAYOUT_HASH_LO
    }

    #[inline]
    pub const fn abi_layout_hash_hi() -> u32 {
        gerry_abi::DSP_ABI_LAYOUT_HASH_HI
    }

    #[inline]
    pub const fn query_caps() -> u32 {
        #[allow(unused_mut)]
        let mut caps = gerry_abi::AUDIO_CAP_FDN_REVERB8
            | gerry_abi::AUDIO_CAP_FDN_SILENCE_FASTPATH
            | gerry_abi::AUDIO_CAP_GAIN_Q2_14
            | gerry_abi::AUDIO_CAP_PITCH_Q4_12
            | gerry_abi::AUDIO_CAP_VOICE_EXT
            | gerry_abi::AUDIO_CAP_TELEMETRY_V4
            | gerry_abi::AUDIO_CAP_ABI_LAYOUT_HASH;
        #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
        {
            caps |= gerry_abi::AUDIO_CAP_SIMD128;
        }
        caps
    }

    #[inline]
    pub fn validate_spsc_header(ring: &gerry_abi::AudioSpscRingBuffer) -> bool {
        ring.validate_v4()
    }

    #[inline]
    pub fn validate_transfer_header(header: &gerry_abi::AudioTransferBatchHeader) -> bool {
        let abi_major = header.flags >> gerry_abi::AUDIO_TRANSFER_ABI_MAJOR_SHIFT;
        header.magic == gerry_abi::AUDIO_SPSC_MAGIC
            && (header.packet_count as usize) <= gerry_abi::AUDIO_TRANSFER_BATCH_CAPACITY
            && (abi_major == 0 || abi_major == gerry_abi::DSP_ABI_VERSION_MAJOR)
    }

    #[inline]
    pub fn record_overrun(&mut self, delta: u32) {
        use core::sync::atomic::Ordering;
        self.engine.record_overrun(delta);
        self.telemetry
            .overrun_count
            .store(self.engine.overrun_count, Ordering::Relaxed);
    }

    #[inline]
    pub fn slab(&self) -> &[u8] {
        &self.slab.0
    }

    #[inline]
    pub fn slab_mut(&mut self) -> &mut [u8] {
        &mut self.slab.0
    }

    #[inline]
    pub fn slab_capacity_bytes(&self) -> u32 {
        DSP_SLAB_CAPACITY_BYTES as u32
    }

    #[inline]
    pub fn user_slab_offset(&self) -> u32 {
        self.engine.assets.user_slab_offset
    }

    #[inline]
    pub fn active_voice_count(&self) -> u32 {
        self.engine.count_active_primary_voices()
    }

    #[inline]
    pub fn commit_asset_direct(&mut self, asset_id: u32, meta: AudioAssetCommitPayload) -> bool {
        self.engine.commit_asset_direct(asset_id, meta)
    }

    #[inline]
    pub fn record_underrun(&mut self, delta: u32) {
        use core::sync::atomic::Ordering;
        self.engine.record_underrun(delta);
        self.telemetry
            .underrun_count
            .store(self.engine.underrun_count, Ordering::Relaxed);
    }

    /// Processes up to `AUDIO_WASM_INBOX_CAPACITY` command packets and renders one 128-sample stereo quantum.
    pub fn process_quantum(&mut self, packets: &[AudioCommandPacket]) {
        self.engine.process_quantum(
            &self.slab,
            packets,
            &mut self.out_l,
            &mut self.out_r,
            &self.telemetry,
        );
    }

    #[inline]
    pub fn out_l(&self) -> &[f32; AUDIO_QUANTUM_FRAMES] {
        &self.out_l
    }

    #[inline]
    pub fn out_r(&self) -> &[f32; AUDIO_QUANTUM_FRAMES] {
        &self.out_r
    }

    #[inline]
    pub fn telemetry(&self) -> &AudioTelemetryLine {
        &self.telemetry
    }
}

#[cfg(feature = "c-abi")]
mod c_abi {
    use super::*;
    use core::cell::UnsafeCell;
    use core::sync::atomic::Ordering;
    use gerry_abi::AUDIO_WASM_INBOX_CAPACITY;

    /// Static interior-mutability wrapper.
    /// - On single-threaded `wasm32` (`not(target_feature = "atomics")`), zero-overhead single-thread access.
    /// - On `wasm32 +atomics`, serialized via a `#![no_std]` `AtomicBool` spinlock.
    /// - On native multi-threaded targets (`rlib`), all C-ABI entrypoints acquire `NATIVE_DSP_LOCK`
    ///   to uphold *Rustonomicon* §3.2/§8.2 aliasing & `Sync` soundness.
    pub(crate) struct SyncCell<T>(pub(crate) UnsafeCell<T>);

    // SAFETY: Single-threaded `wasm32` executes strictly on one audio render thread; multi-threaded
    // targets (`native` and `wasm32 +atomics`) serialize all mutable access via `lock_dsp()`.
    unsafe impl<T> Sync for SyncCell<T> {}

    #[cfg(not(target_arch = "wasm32"))]
    static NATIVE_DSP_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

    #[cfg(all(target_arch = "wasm32", target_feature = "atomics"))]
    static WASM_ATOMIC_LOCK: core::sync::atomic::AtomicBool =
        core::sync::atomic::AtomicBool::new(false);

    #[cfg(all(target_arch = "wasm32", target_feature = "atomics"))]
    struct WasmSpinGuard;

    #[cfg(all(target_arch = "wasm32", target_feature = "atomics"))]
    impl Drop for WasmSpinGuard {
        #[inline]
        fn drop(&mut self) {
            WASM_ATOMIC_LOCK.store(false, Ordering::Release);
        }
    }

    #[cfg(not(target_arch = "wasm32"))]
    #[inline]
    fn lock_dsp() -> std::sync::MutexGuard<'static, ()> {
        NATIVE_DSP_LOCK.lock().unwrap_or_else(|e| e.into_inner())
    }

    #[cfg(all(target_arch = "wasm32", target_feature = "atomics"))]
    #[inline]
    fn lock_dsp() -> WasmSpinGuard {
        while WASM_ATOMIC_LOCK
            .compare_exchange_weak(false, true, Ordering::Acquire, Ordering::Relaxed)
            .is_err()
        {
            core::hint::spin_loop();
        }
        WasmSpinGuard
    }

    #[cfg(all(target_arch = "wasm32", not(target_feature = "atomics")))]
    struct NoopGuard;

    #[cfg(all(target_arch = "wasm32", not(target_feature = "atomics")))]
    #[inline(always)]
    fn lock_dsp() -> NoopGuard {
        NoopGuard
    }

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
    #[cfg(test)]
    pub(crate) static DSP_ENGINE: SyncCell<DspEngine> =
        SyncCell(UnsafeCell::new(DspEngine::zeroed()));
    #[cfg(not(test))]
    static DSP_ENGINE: SyncCell<DspEngine> = SyncCell(UnsafeCell::new(DspEngine::zeroed()));

    /// Returns the Audio DSP ABI version (`gerry_abi::DSP_ABI_VERSION`).
    #[no_mangle]
    pub extern "C" fn dsp_abi_version() -> u32 {
        gerry_abi::DSP_ABI_VERSION
    }

    /// Returns the low 32 bits of `gerry_abi::DSP_ABI_LAYOUT_HASH`.
    #[no_mangle]
    pub extern "C" fn dsp_abi_layout_hash_lo() -> u32 {
        gerry_abi::DSP_ABI_LAYOUT_HASH_LO
    }

    /// Returns the high 32 bits of `gerry_abi::DSP_ABI_LAYOUT_HASH`.
    #[no_mangle]
    pub extern "C" fn dsp_abi_layout_hash_hi() -> u32 {
        gerry_abi::DSP_ABI_LAYOUT_HASH_HI
    }

    /// Returns bitmask of compiled DSP engine capabilities (`AUDIO_CAP_*`).
    #[no_mangle]
    pub extern "C" fn dsp_query_caps() -> u32 {
        #[allow(unused_mut)]
        let mut caps = gerry_abi::AUDIO_CAP_FDN_REVERB8
            | gerry_abi::AUDIO_CAP_FDN_SILENCE_FASTPATH
            | gerry_abi::AUDIO_CAP_GAIN_Q2_14
            | gerry_abi::AUDIO_CAP_PITCH_Q4_12
            | gerry_abi::AUDIO_CAP_VOICE_EXT
            | gerry_abi::AUDIO_CAP_TELEMETRY_V4
            | gerry_abi::AUDIO_CAP_ABI_LAYOUT_HASH;
        #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
        {
            caps |= gerry_abi::AUDIO_CAP_SIMD128;
        }
        caps
    }

    /// Validates SPSC producer header fields (`magic`, `capacity_mask`, `dsp_abi_version`, 64-bit layout hash).
    /// Returns `1` on match, `0` on ABI/layout mismatch.
    #[no_mangle]
    pub extern "C" fn dsp_validate_spsc_header(
        magic: u32,
        capacity_mask: u32,
        abi_version: u32,
        layout_hash_lo: u32,
        layout_hash_hi: u32,
    ) -> u32 {
        if magic == gerry_abi::AUDIO_SPSC_MAGIC
            && capacity_mask == gerry_abi::AUDIO_SPSC_MASK
            && abi_version == gerry_abi::DSP_ABI_VERSION
            && layout_hash_lo == gerry_abi::DSP_ABI_LAYOUT_HASH_LO
            && layout_hash_hi == gerry_abi::DSP_ABI_LAYOUT_HASH_HI
        {
            1
        } else {
            0
        }
    }

    /// Initializes the DSP engine across `8_000..=192_000 Hz`, precomputes continuous 3-biquad
    /// Minimum-Phase Cytomic HRIR reference tables & pairwise-prime FDN delay lengths, and populates
    /// built-in procedural SFX/VO/Music/Ambience assets when `procedural-bank` is enabled.
    #[no_mangle]
    pub extern "C" fn dsp_init(sample_rate_hz: f32) {
        let _guard = lock_dsp();

        // SAFETY: `lock_dsp()` serializes exclusive mutable access to all static DSP cells.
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
    /// Uses raw pointer `.cast()` to avoid creating intermediate `&mut` references into `UnsafeCell`.
    #[no_mangle]
    pub extern "C" fn dsp_inbox_ptr() -> *mut AudioCommandPacket {
        DSP_INBOX.0.get().cast::<AudioCommandPacket>()
    }

    /// 64-byte aligned pointer to the `64 B` `AudioTelemetryLine`.
    #[no_mangle]
    pub extern "C" fn dsp_telemetry_ptr() -> *const AudioTelemetryLine {
        DSP_TELEMETRY.0.get().cast_const()
    }

    /// 64-byte aligned pointer to the `128`-sample (`512 B`) Left output buffer.
    #[no_mangle]
    pub extern "C" fn dsp_out_l_ptr() -> *const f32 {
        DSP_OUT_L.0.get().cast::<f32>().cast_const()
    }

    /// 64-byte aligned pointer to the `128`-sample (`512 B`) Right output buffer.
    #[no_mangle]
    pub extern "C" fn dsp_out_r_ptr() -> *const f32 {
        DSP_OUT_R.0.get().cast::<f32>().cast_const()
    }

    /// 64-byte aligned base pointer to the static sample slab (`56 MiB` default, `16 MiB` under `slab-mib-16`).
    #[no_mangle]
    pub extern "C" fn dsp_slab_ptr() -> *mut u8 {
        DSP_SAMPLE_SLAB.0.get().cast::<u8>()
    }

    /// Total capacity in bytes of the static sample slab (`58,720,256 B` default or `16,777,216 B` for `lite`).
    #[no_mangle]
    pub extern "C" fn dsp_slab_capacity_bytes() -> u32 {
        DSP_SLAB_CAPACITY_BYTES as u32
    }

    /// First free 64-byte-aligned byte offset inside `dsp_slab_ptr()` above the built-in procedural SFX bank.
    #[no_mangle]
    pub extern "C" fn dsp_user_slab_offset() -> u32 {
        let _guard = lock_dsp();

        // SAFETY: `lock_dsp()` serializes read access to `DSP_ENGINE`.
        unsafe { (*DSP_ENGINE.0.get()).assets.user_slab_offset }
    }

    /// Current active primary voice count (`0..=64`).
    #[no_mangle]
    pub extern "C" fn dsp_active_voice_count() -> u32 {
        let _guard = lock_dsp();

        // SAFETY: `lock_dsp()` serializes read access to `DSP_ENGINE`.
        unsafe { (*DSP_ENGINE.0.get()).count_active_primary_voices() }
    }

    /// Immediately registers an uploaded PCM/IMA-ADPCM asset directly on the worklet message thread
    /// (ensures `CommitAsset` never drops when `AudioContext.state === 'suspended'` or inbox is full).
    /// Returns `1` on success, `0` if rejected by built-in bank protection or bounds/alignment checks.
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
        let _guard = lock_dsp();

        let meta = AudioAssetCommitPayload {
            slab_byte_offset,
            sample_frames,
            loop_start_frame,
            loop_end_frame,
            sample_rate_hz,
            encoding_and_channels,
            _reserved: 0,
        };
        // SAFETY: `lock_dsp()` serializes exclusive mutable access to `DSP_ENGINE`.
        unsafe {
            if (*DSP_ENGINE.0.get()).commit_asset_direct(asset_id, meta) {
                1
            } else {
                0
            }
        }
    }

    /// Increments the real-time underrun telemetry counter (called by worklet host on quantum budget
    /// overrun or Mode B inbox overflow).
    #[no_mangle]
    pub extern "C" fn dsp_report_underrun(delta: u32) {
        let _guard = lock_dsp();

        // SAFETY: `lock_dsp()` serializes exclusive mutable access to `DSP_ENGINE` and `DSP_TELEMETRY`.
        unsafe {
            let engine = &mut *DSP_ENGINE.0.get();
            engine.record_underrun(delta);
            (*DSP_TELEMETRY.0.get())
                .underrun_count
                .store(engine.underrun_count, Ordering::Relaxed);
        }
    }

    /// Increments the real-time producer/worklet ring overrun saturation telemetry counter.
    #[no_mangle]
    pub extern "C" fn dsp_report_overrun(delta: u32) {
        let _guard = lock_dsp();

        // SAFETY: `lock_dsp()` serializes exclusive mutable access to `DSP_ENGINE` and `DSP_TELEMETRY`.
        unsafe {
            let engine = &mut *DSP_ENGINE.0.get();
            engine.record_overrun(delta);
            (*DSP_TELEMETRY.0.get())
                .overrun_count
                .store(engine.overrun_count, Ordering::Relaxed);
        }
    }

    /// Executes one 128-sample Web Audio quantum (`2.666 ms` @ 48 kHz), draining `packet_count`
    /// commands from `dsp_inbox_ptr()` and writing 4× true-peak brickwall-limited stereo PCM to `dsp_out_l/r_ptr()`.
    #[no_mangle]
    pub extern "C" fn dsp_process_quantum(packet_count: u32) {
        let _guard = lock_dsp();

        let truncated = (packet_count as usize) > AUDIO_WASM_INBOX_CAPACITY;
        let count = (packet_count as usize).min(AUDIO_WASM_INBOX_CAPACITY);
        // SAFETY: `lock_dsp()` serializes exclusive mutable access to all static DSP cells, and `count <= AUDIO_WASM_INBOX_CAPACITY`.
        unsafe {
            let inbox = core::slice::from_raw_parts((*DSP_INBOX.0.get()).0.as_ptr(), count);
            let slab = &*DSP_SAMPLE_SLAB.0.get();
            let out_l = &mut (*DSP_OUT_L.0.get()).0;
            let out_r = &mut (*DSP_OUT_R.0.get()).0;
            let telemetry = &*DSP_TELEMETRY.0.get();
            let engine = &mut *DSP_ENGINE.0.get();
            if truncated {
                engine.record_underrun(1);
                engine.record_dsp_dropped((packet_count as usize - count) as u32);
            }
            engine.process_quantum(slab, inbox, out_l, out_r, telemetry);
        }
    }
}

#[cfg(feature = "c-abi")]
pub use c_abi::*;

#[cfg(all(target_arch = "wasm32", feature = "c-abi", not(test)))]
#[panic_handler]
fn panic(_info: &core::panic::PanicInfo) -> ! {
    core::arch::wasm32::unreachable()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(feature = "c-abi")]
    use crate::assets::{encode_ima_adpcm_block_64, IMA_ADPCM_BLOCK_BYTES};
    #[cfg(all(feature = "c-abi", feature = "procedural-bank"))]
    use crate::assets::{
        ASSET_AMB_DECORRELATED_WIND, ASSET_MUSIC_COMBAT_STEM, ASSET_SFX_EXPLOSION,
        ASSET_SFX_RIFLE_SHOT, ASSET_VO_SYNTH_DIALOGUE,
    };
    use crate::reverb_limiter::HouseholderFdnReverb8;
    #[cfg(all(feature = "c-abi", feature = "procedural-bank"))]
    use crate::reverb_limiter::LIMITER_CEILING_LINEAR;
    #[cfg(feature = "c-abi")]
    use gerry_abi::{
        pack_bus_and_flags, pack_gain_q2_14, pack_pitch_q4_12, AudioAssetCommitPayload,
        AudioCommandPayload, AudioListenerRotPayload, AudioParamPayload, AudioSpscRingBuffer,
        AudioVoiceExtPayload, AudioVoiceSpatialPayload, AUDIO_BUS_AMBIENCE, AUDIO_BUS_COMBAT,
        AUDIO_BUS_CRITICAL, AUDIO_BUS_DIALOGUE, AUDIO_BUS_MASTER, AUDIO_BUS_MUSIC,
        AUDIO_CAP_ABI_LAYOUT_HASH, AUDIO_CAP_FDN_REVERB8, AUDIO_CAP_FDN_SILENCE_FASTPATH,
        AUDIO_CAP_GAIN_Q2_14, AUDIO_CAP_PITCH_Q4_12, AUDIO_CAP_TELEMETRY_V4, AUDIO_CAP_VOICE_EXT,
        AUDIO_FMT_IMA_ADPCM, AUDIO_FMT_PCM_F32, AUDIO_FMT_PCM_I16, AUDIO_OP_COMMIT_ASSET,
        AUDIO_OP_PLAY_VOICE, AUDIO_OP_SET_BUS_GAIN, AUDIO_OP_SET_LISTENER_ROT, AUDIO_OP_SET_PARAM,
        AUDIO_OP_SET_VOICE_EXT, AUDIO_OP_STOP_VOICE, AUDIO_OP_UPDATE_VOICE_SPATIAL,
        AUDIO_PARAM_BUS_LPF_HZ_BASE, AUDIO_PARAM_DIST_MAX_M, AUDIO_PARAM_DIST_MODEL,
        AUDIO_PARAM_DIST_REF_M, AUDIO_PARAM_DIST_ROLLOFF, AUDIO_PARAM_DUCK_ATTACK_MS,
        AUDIO_PARAM_DUCK_CARVE_DB, AUDIO_PARAM_DUCK_DEPTH_DB, AUDIO_PARAM_DUCK_RELEASE_MS,
        AUDIO_PARAM_REVERB_DAMPING, AUDIO_PARAM_REVERB_PRE_DELAY_MS,
        AUDIO_PARAM_REVERB_RETURN_GAIN, AUDIO_PARAM_REVERB_RT60_DC, AUDIO_PARAM_REVERB_RT60_HF,
        AUDIO_PITCH_Q4_12_ONE, AUDIO_REVERB_PRESET_LARGE_CATHEDRAL, AUDIO_SPSC_MAGIC,
        AUDIO_SPSC_MASK, AUDIO_VOICE_EXT_FLAG_CONE, AUDIO_VOICE_EXT_FLAG_DOPPLER,
        AUDIO_VOICE_EXT_FLAG_REVERB_PRESET, AUDIO_VOICE_EXT_FLAG_START_OFFSET,
        DSP_ABI_LAYOUT_HASH_HI, DSP_ABI_LAYOUT_HASH_LO, DSP_ABI_VERSION,
    };
    #[cfg(all(not(feature = "c-abi"), not(target_arch = "wasm32")))]
    use gerry_abi::{
        pack_bus_and_flags, pack_gain_q2_14, AudioAssetCommitPayload, AudioCommandPayload,
        AudioParamPayload, AudioVoiceSpatialPayload, AUDIO_BUS_COMBAT, AUDIO_FMT_PCM_F32,
        AUDIO_OP_PLAY_VOICE, AUDIO_OP_SET_PARAM, AUDIO_OP_STOP_VOICE,
        AUDIO_PARAM_REVERB_RETURN_GAIN, AUDIO_PITCH_Q4_12_ONE,
    };
    use std::sync::Mutex;

    #[cfg(feature = "c-abi")]
    static C_ABI_TEST_LOCK: Mutex<()> = Mutex::new(());

    #[cfg(any(feature = "c-abi", not(target_arch = "wasm32")))]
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
                    gain_q2_14: pack_gain_q2_14(gain),
                    pitch_q4_12: AUDIO_PITCH_Q4_12_ONE,
                    obstruction_unorm16: (obs.clamp(0.0, 1.0) * 65535.0) as u16,
                    occlusion_unorm16: (occ.clamp(0.0, 1.0) * 65535.0) as u16,
                    reverb_send_unorm16: (rev.clamp(0.0, 1.0) * 65535.0) as u16,
                    fade_samples_u16: 32,
                },
            },
        }
    }

    #[cfg(feature = "c-abi")]
    fn make_bus_gain_packet(bus_id: u8, gain: f32) -> AudioCommandPacket {
        let mut p = AudioCommandPacket::nop();
        p.opcode = AUDIO_OP_SET_BUS_GAIN;
        p.bus_and_flags = bus_id & 0x07;
        p.payload = AudioCommandPayload {
            voice: AudioVoiceSpatialPayload {
                pos_xyz: [0.0; 3],
                gain_q2_14: pack_gain_q2_14(gain),
                pitch_q4_12: 0,
                obstruction_unorm16: 0,
                occlusion_unorm16: 0,
                reverb_send_unorm16: 0,
                fade_samples_u16: 0,
            },
        };
        p
    }

    #[cfg(any(feature = "c-abi", not(target_arch = "wasm32")))]
    fn make_set_param_packet(
        param_id: u16,
        flags: u16,
        value_f32: f32,
        smooth_ms: f32,
        value_u32: u32,
    ) -> AudioCommandPacket {
        let mut p = AudioCommandPacket::nop();
        p.opcode = AUDIO_OP_SET_PARAM;
        p.payload = AudioCommandPayload {
            param: AudioParamPayload {
                param_id,
                flags,
                value_f32,
                smooth_ms,
                value_u32,
                _reserved: [0; 2],
            },
        };
        p
    }

    #[cfg(all(
        feature = "c-abi",
        feature = "procedural-bank",
        not(feature = "slab-mib-16")
    ))]
    #[test]
    fn dsp_c_abi_pointers_are_aligned_and_procedural_bank_ready() {
        assert_eq!(dsp_abi_version(), gerry_abi::DSP_ABI_VERSION);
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

        // Built-in procedural asset IDs 0..=7 must be protected from external overwrite!
        let enc = 1 | ((AUDIO_FMT_PCM_F32 as u16) << 4) | (0xFF << 8);
        assert_eq!(
            dsp_commit_asset_direct(0, user_off, 256, 0, 0, 48_000, enc),
            0,
            "Built-in asset 0 must reject external overwrite"
        );
        assert_eq!(
            dsp_commit_asset_direct(7, user_off, 256, 0, 0, 48_000, enc),
            0,
            "Built-in asset 7 must reject external overwrite"
        );
        assert_eq!(
            dsp_commit_asset_direct(10, 0, 256, 0, 0, 48_000, enc),
            0,
            "Commit below user_slab_offset must be rejected"
        );

        dsp_process_quantum(0);
    }

    #[cfg(all(feature = "c-abi", feature = "procedural-bank"))]
    #[test]
    fn binaural_itd_ild_lateralizes_left_and_right_sources_correctly() {
        let _guard = C_ABI_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        dsp_init(48_000.0);
        // Upload a 4 kHz tone to verify strong Duplex-Theory HF ILD alongside RifleShot broadband lateralization
        let off = dsp_user_slab_offset();
        // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
        unsafe {
            let dst =
                core::slice::from_raw_parts_mut(dsp_slab_ptr().add(off as usize) as *mut f32, 2048);
            for (i, s) in dst.iter_mut().enumerate() {
                *s = 0.6
                    * crate::math::fast_sin(
                        core::f32::consts::TAU * 4000.0 * (i as f32 / 48_000.0),
                    );
            }
        }
        let enc = 1 | ((AUDIO_FMT_PCM_F32 as u16) << 4) | (0xFF << 8);
        assert_eq!(dsp_commit_asset_direct(12, off, 2048, 0, 0, 48_000, enc), 1);

        // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
        let inbox = unsafe { core::slice::from_raw_parts_mut(dsp_inbox_ptr(), 4) };
        inbox[0] = make_play_packet(
            1,
            12,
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
        for _ in 0..8 {
            // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
            let out_l = unsafe { core::slice::from_raw_parts(dsp_out_l_ptr(), 128) };
            // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
            let out_r = unsafe { core::slice::from_raw_parts(dsp_out_r_ptr(), 128) };
            for i in 0..128 {
                energy_l += out_l[i] * out_l[i];
                energy_r += out_r[i] * out_r[i];
            }
            dsp_process_quantum(0);
        }
        assert!(
            energy_l > energy_r * 4.0,
            "Left 4 kHz emitter must produce strong Duplex-Theory HF ILD in Left ear: L={energy_l}, R={energy_r}"
        );
        assert!(
            energy_r > 0.001,
            "Contralateral right ear must retain non-zero diffracted energy: R={energy_r}"
        );

        dsp_init(48_000.0);
        // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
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
            // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
            let out_l = unsafe { core::slice::from_raw_parts(dsp_out_l_ptr(), 128) };
            // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
            let out_r = unsafe { core::slice::from_raw_parts(dsp_out_r_ptr(), 128) };
            for i in 0..128 {
                right_el += out_l[i] * out_l[i];
                right_er += out_r[i] * out_r[i];
            }
            dsp_process_quantum(0);
        }
        assert!(
            right_er > right_el * 1.65,
            "Right rifle shot must lateralize cleanly into Right ear (Duplex Theory 0.75 LF floor): L={right_el}, R={right_er}"
        );
        assert!(
            right_el > 0.001,
            "Contralateral left ear must retain non-zero LF diffraction energy: L={right_el}"
        );
    }

    #[cfg(feature = "c-abi")]
    #[test]
    fn series_top8_hrtf_preserves_woodworth_itd_without_zero_delay_pre_echo() {
        let _guard = C_ABI_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        dsp_init(48_000.0);
        let off = dsp_user_slab_offset();
        let frames = 256u32;
        // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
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

        // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
        let inbox = unsafe { core::slice::from_raw_parts_mut(dsp_inbox_ptr(), 1) };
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
        // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
        cap_l.extend_from_slice(unsafe { core::slice::from_raw_parts(dsp_out_l_ptr(), 128) });
        // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
        cap_r.extend_from_slice(unsafe { core::slice::from_raw_parts(dsp_out_r_ptr(), 128) });
        dsp_process_quantum(0);
        // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
        cap_l.extend_from_slice(unsafe { core::slice::from_raw_parts(dsp_out_l_ptr(), 128) });
        // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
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

    #[cfg(all(feature = "c-abi", feature = "procedural-bank"))]
    #[test]
    fn hard_90_deg_preserves_contralateral_ear_and_overhead_zenith_is_symmetric() {
        let _guard = C_ABI_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        dsp_init(48_000.0);
        // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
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
            // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
            let ol = unsafe { core::slice::from_raw_parts(dsp_out_l_ptr(), 128) };
            // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
            let or = unsafe { core::slice::from_raw_parts(dsp_out_r_ptr(), 128) };
            for i in 0..128 {
                e_l += ol[i] * ol[i];
                e_r += or[i] * or[i];
            }
            dsp_process_quantum(0);
        }
        assert!(
            e_l > e_r * 1.65,
            "Left ear should dominate at -90 deg (Duplex Theory 0.75 LF floor): L={e_l}, R={e_r}"
        );
        assert!(
            e_r > 0.001,
            "Contralateral right ear must stay audible (>0) at -90 deg, got {e_r}"
        );

        dsp_init(48_000.0);
        // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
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
            // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
            let ol = unsafe { core::slice::from_raw_parts(dsp_out_l_ptr(), 128) };
            // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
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

    #[cfg(feature = "c-abi")]
    #[test]
    fn nan_and_inf_in_uploaded_f32_pcm_never_poison_healthy_voices() {
        let _guard = C_ABI_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        dsp_init(48_000.0);
        let bad_off = dsp_user_slab_offset();
        let good_off = bad_off + 2048;
        // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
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

        // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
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
        // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
        cap.extend_from_slice(unsafe { core::slice::from_raw_parts(dsp_out_l_ptr(), 128) });
        dsp_process_quantum(0);
        // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
        cap.extend_from_slice(unsafe { core::slice::from_raw_parts(dsp_out_l_ptr(), 128) });

        for (idx, &s) in cap[100..130].iter().enumerate() {
            assert!(
                s.is_finite() && (s - 0.25).abs() < 0.02,
                "Healthy carrier poisoned at sample {}: got {s}",
                100 + idx
            );
        }
    }

    #[cfg(feature = "c-abi")]
    #[test]
    fn limiter_catches_fs4_fs3_fs25_inter_sample_overs_and_has_zero_soft_knee_boost_ripple() {
        let _guard = C_ABI_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let enc = 1 | ((AUDIO_FMT_PCM_F32 as u16) << 4) | (0xFF << 8);

        // Helper: measures 16x windowed-sinc true peak of steady-state limiter output
        let measure_true_peak_16x = |gen: &dyn Fn(usize) -> f32| -> f32 {
            dsp_init(48_000.0);
            let off = dsp_user_slab_offset();
            // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
            unsafe {
                let dst = core::slice::from_raw_parts_mut(
                    dsp_slab_ptr().add(off as usize) as *mut f32,
                    2048,
                );
                for (i, sample) in dst.iter_mut().enumerate() {
                    *sample = gen(i);
                }
            }
            assert_eq!(
                dsp_commit_asset_direct(30, off, 2048, 0, 2048, 48_000, enc),
                1
            );
            // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
            let inbox = unsafe { core::slice::from_raw_parts_mut(dsp_inbox_ptr(), 1) };
            let mut p = make_play_packet(
                1,
                30,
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
            p.payload.voice.fade_samples_u16 = 16;
            inbox[0] = p;
            dsp_process_quantum(1);
            for _ in 0..4 {
                dsp_process_quantum(0);
            }
            let mut cap = Vec::with_capacity(512);
            for _ in 0..4 {
                dsp_process_quantum(0);
                // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
                cap.extend_from_slice(unsafe { core::slice::from_raw_parts(dsp_out_l_ptr(), 128) });
            }
            let mut tp = 0.0f32;
            for idx in 48..(cap.len() - 48) {
                for sub in 0..16 {
                    let f = (sub as f32) / 16.0;
                    let mut acc = 0.0f32;
                    for m in -20i32..=20i32 {
                        let x = (m as f32) - f;
                        let sinc = if x.abs() < 1e-6 {
                            1.0
                        } else {
                            (core::f32::consts::PI * x).sin() / (core::f32::consts::PI * x)
                        };
                        let win = 0.54 + 0.46 * (core::f32::consts::PI * x / 20.0).cos();
                        acc += cap[(idx as i32 + m) as usize] * sinc * win;
                    }
                    tp = tp.max(acc.abs());
                }
            }
            tp
        };

        // 1. fs/4 +45deg, fs/3, and fs/2.5 inter-sample overs MUST all stay <= 0.967 (-0.29 dBTP)
        let tp_fs4 = measure_true_peak_16x(&|i| if (i & 2) == 0 { 0.95 } else { -0.95 });
        let tp_fs3 = measure_true_peak_16x(&|i| {
            (0.95 / (2.0 * core::f32::consts::PI / 3.0).sin())
                * (2.0 * core::f32::consts::PI * (i as f32) / 3.0).sin()
        });
        let tp_fs25 =
            measure_true_peak_16x(&|i| 1.15 * (core::f32::consts::TAU * 0.4 * (i as f32)).sin());

        assert!(
            tp_fs4 <= 0.967,
            "ITU-R BS.1770-4 limiter fs/4 true peak exceeded 0.967: {tp_fs4}"
        );
        assert!(
            tp_fs3 <= 0.967,
            "ITU-R BS.1770-4 limiter fs/3 true peak exceeded 0.967: {tp_fs3}"
        );
        assert!(
            tp_fs25 <= 0.967,
            "ITU-R BS.1770-4 limiter fs/2.5 true peak exceeded 0.967: {tp_fs25}"
        );

        // 2. Steady 0.80 DC input in soft knee (`[-3.0 .. -1.3 dBFS]`): gain must NEVER exceed 1.0!
        dsp_init(48_000.0);
        let off2 = dsp_user_slab_offset();
        // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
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
        // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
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
            // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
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
        // Keep the 512 KiB FDN in static storage (matching production `.bss` layout) so debug
        // test threads on Windows (1 MiB stack) never stack-allocate multiple copies.
        static TEST_FDN: Mutex<HouseholderFdnReverb8> = Mutex::new(HouseholderFdnReverb8::zeroed());
        let mut rev = TEST_FDN.lock().unwrap_or_else(|e| e.into_inner());

        // 1. Verify pairwise-coprime prime delay scaling across 8 / 16 / 44.1 / 48 / 96 / 192 kHz
        for &sr in &[
            8_000.0f32, 16_000.0, 44_100.0, 48_000.0, 96_000.0, 192_000.0,
        ] {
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

        // 2. Verify Jot proportional 8 kHz HF damping consistency across 44.1 / 48 / 96 / 192 kHz (< 2.5 dB!)
        let mut measure_8k_db = |sr: f32| -> f32 {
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
        let db_192 = measure_8k_db(192_000.0);
        assert!(
            (db_48 - db_44).abs() < 2.5
                && (db_96 - db_48).abs() < 2.5
                && (db_192 - db_48).abs() < 2.5,
            "Jot FDN 8 kHz damping must stay consistent across 44.1/48/96/192 kHz: 44.1k={db_44:.2}dB, 48k={db_48:.2}dB, 96k={db_96:.2}dB, 192k={db_192:.2}dB"
        );

        // 3. Verify 30 Hz input + output DC blockers eliminate steady-state DC excitation
        rev.init(48_000.0);
        let send_dc = [0.8f32; 128];
        let mut wl = [0.0f32; 128];
        let mut wr = [0.0f32; 128];
        for _ in 0..800 {
            rev.process_quantum_128(&send_dc, &mut wl, &mut wr);
        }
        let max_steady_dc = wl.iter().fold(0.0f32, |m, &s| m.max(s.abs()));
        assert!(
            max_steady_dc < 1.0e-4,
            "FDN DC blockers must suppress steady-state 0.8 DC input to < 1e-4 (-80 dBFS), got {max_steady_dc:e}"
        );
    }

    #[cfg(feature = "c-abi")]
    #[test]
    fn ima_adpcm_block_cache_round_trips_fractional_pitch_and_commit_gen_invalidates() {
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
        // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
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
            dsp_commit_asset_direct(50, off, total_frames, 0, total_frames, 48_000, enc),
            1
        );

        // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
        let inbox = unsafe { core::slice::from_raw_parts_mut(dsp_inbox_ptr(), 1) };
        let mut p = make_play_packet(
            1,
            50,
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
        p.payload.voice.fade_samples_u16 = 16;
        p.payload.voice.pitch_q4_12 = 3968; // 0.96875x fractional pitch crossing 64-frame block boundaries!
        inbox[0] = p;
        dsp_process_quantum(1);
        dsp_process_quantum(0);
        // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
        let ol = unsafe { core::slice::from_raw_parts(dsp_out_l_ptr(), 128) };
        let rms: f32 = crate::math::fast_sqrt(ol.iter().map(|s| s * s).sum::<f32>() / 128.0);
        assert!(
            rms > 0.35 && rms < 0.75,
            "Decoded fractional-pitch IMA-ADPCM 660 Hz sine must match source RMS (~0.52), got {rms}"
        );

        // Overwrite SAME slab offset with silence and re-commit asset 50 -> commit_gen MUST invalidate cache!
        // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
        unsafe {
            let slab_bytes = core::slice::from_raw_parts_mut(
                dsp_slab_ptr().add(off as usize),
                num_blocks * IMA_ADPCM_BLOCK_BYTES,
            );
            slab_bytes.fill(0);
        }
        assert_eq!(
            dsp_commit_asset_direct(50, off, total_frames, 0, total_frames, 48_000, enc),
            1
        );
        for _ in 0..3 {
            dsp_process_quantum(0);
        }
        // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
        let ol2 = unsafe { core::slice::from_raw_parts(dsp_out_l_ptr(), 128) };
        let peak_after = ol2.iter().fold(0.0f32, |m, &s| m.max(s.abs()));
        assert!(
            peak_after < 1.0e-4,
            "Re-committing IMA-ADPCM at same slab offset must invalidate cached blocks via commit_gen: got {peak_after}"
        );
    }

    #[cfg(feature = "c-abi")]
    #[test]
    fn steal_fade_uses_full_8ms_even_when_incoming_voice_has_short_attack_fade() {
        let _guard = C_ABI_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        dsp_init(48_000.0);
        let off = dsp_user_slab_offset();
        // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
        unsafe {
            let dc =
                core::slice::from_raw_parts_mut(dsp_slab_ptr().add(off as usize) as *mut f32, 4096);
            dc.fill(0.5);
        }
        let sil_off = off + 20_000;
        // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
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

        // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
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
        dsp_process_quantum(0);

        // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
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
        dsp_process_quantum(1);
        dsp_process_quantum(0);
        // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
        let ol = unsafe { core::slice::from_raw_parts(dsp_out_l_ptr(), 128) };
        assert!(
            ol[120] > 0.15,
            "Stolen voice must still be smoothly fading at ~3.7 ms (full 8.0 ms steal-fade, not 64-sample cut!): got {}",
            ol[120]
        );
    }

    #[cfg(feature = "c-abi")]
    #[test]
    fn obstruction_preserves_4khz_reverb_hf_while_occlusion_cuts_both_direct_and_reverb() {
        let _guard = C_ABI_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let enc = 1 | ((AUDIO_FMT_PCM_F32 as u16) << 4) | (0xFF << 8);

        let run_reverb_4k_db = |obs: f32, occ: f32| -> f32 {
            dsp_init(48_000.0);
            let off = dsp_user_slab_offset();
            let frames = 2400u32; // 50 ms burst of 4 kHz sine
                                  // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
            unsafe {
                let dst = core::slice::from_raw_parts_mut(
                    dsp_slab_ptr().add(off as usize) as *mut f32,
                    frames as usize,
                );
                for (i, s) in dst.iter_mut().enumerate() {
                    *s = 0.6
                        * crate::math::fast_sin(
                            core::f32::consts::TAU * 4000.0 * (i as f32 / 48_000.0),
                        );
                }
            }
            assert_eq!(
                dsp_commit_asset_direct(70, off, frames, 0, 0, 48_000, enc),
                1
            );
            // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
            let inbox = unsafe { core::slice::from_raw_parts_mut(dsp_inbox_ptr(), 1) };
            let mut p = make_play_packet(
                10,
                70,
                AUDIO_BUS_COMBAT,
                4,
                false,
                true,
                [0.0, 0.0, -3.0],
                1.0,
                obs,
                occ,
                1.0,
            );
            p.payload.voice.fade_samples_u16 = 16;
            inbox[0] = p;
            dsp_process_quantum(1);
            // Wait for 50 ms burst + tail drain (~25 quanta), then measure pure wet reverb tail quanta 30..60!
            for _ in 0..29 {
                dsp_process_quantum(0);
            }
            let mut energy = 0.0f32;
            for _ in 0..30 {
                dsp_process_quantum(0);
                // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
                let out_l = unsafe { core::slice::from_raw_parts(dsp_out_l_ptr(), 128) };
                for &s in out_l {
                    energy += s * s;
                }
            }
            10.0 * (energy / (30.0 * 128.0) + 1.0e-18).log10()
        };

        let db_open = run_reverb_4k_db(0.0, 0.0);
        let db_obs = run_reverb_4k_db(1.0, 0.0);
        let db_occ = run_reverb_4k_db(0.0, 1.0);

        assert!(
            (db_obs - db_open).abs() < 3.0,
            "Obstruction must preserve full-bandwidth 4 kHz reverb (< 3 dB delta vs open): open={db_open:.2}dB, obs={db_obs:.2}dB"
        );
        assert!(
            db_obs - db_occ > 15.0,
            "Occlusion must heavily attenuate + muffle 4 kHz reverb vs obstruction: obs={db_obs:.2}dB, occ={db_occ:.2}dB"
        );
    }

    #[cfg(all(feature = "c-abi", feature = "procedural-bank"))]
    #[test]
    fn voice_stealing_64_plus_8_shadow_fades_and_brickwall_limiter_never_clip() {
        let _guard = C_ABI_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        dsp_init(48_000.0);
        // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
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
                // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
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

            // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
            let out_l = unsafe { core::slice::from_raw_parts(dsp_out_l_ptr(), 128) };
            // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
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

    #[cfg(feature = "c-abi")]
    #[test]
    fn commit_asset_opcode7_plays_uploaded_pcm_and_flushes_subnormal_tails() {
        let _guard = C_ABI_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        dsp_init(48_000.0);
        let user_off = dsp_user_slab_offset();
        let frames = 512u32;
        // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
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

        // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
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

        // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
        let out_l = unsafe { core::slice::from_raw_parts(dsp_out_l_ptr(), 128) };
        let rms: f32 = out_l.iter().map(|s| s * s).sum();
        assert!(
            rms > 1.0e-5,
            "Uploaded CommitAsset #42 must render non-zero audio"
        );

        // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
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
            // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
            let ol = unsafe { core::slice::from_raw_parts(dsp_out_l_ptr(), 128) };
            for &s in ol {
                assert!(
                    s == 0.0 || s.abs() >= f32::MIN_POSITIVE,
                    "Subnormal float leaked to output: {s:e}"
                );
            }
        }
    }

    #[cfg(feature = "c-abi")]
    #[test]
    fn sample_rates_16khz_and_192khz_preserve_exact_pitch_and_occlusion_cutoff() {
        let _guard = C_ABI_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let enc = 1 | ((AUDIO_FMT_PCM_F32 as u16) << 4) | (0xFF << 8);

        // 1. 1000 Hz sine @ 48 kHz played natively at 16 kHz and 192 kHz -> must render ~1000 Hz!
        for &sr in &[16_000.0f32, 44_100.0, 48_000.0, 96_000.0, 192_000.0] {
            dsp_init(sr);
            let off = dsp_user_slab_offset();
            let frames = 48_000u32;
            // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
            unsafe {
                let dst = core::slice::from_raw_parts_mut(
                    dsp_slab_ptr().add(off as usize) as *mut f32,
                    frames as usize,
                );
                for (i, s) in dst.iter_mut().enumerate() {
                    *s = 0.5 * (core::f32::consts::TAU * 1000.0 * (i as f32 / 48_000.0)).sin();
                }
            }
            assert_eq!(
                dsp_commit_asset_direct(80, off, frames, 0, frames, 48_000, enc),
                1
            );
            // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
            let inbox = unsafe { core::slice::from_raw_parts_mut(dsp_inbox_ptr(), 1) };
            let mut p = make_play_packet(
                1,
                80,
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
            p.payload.voice.fade_samples_u16 = 16;
            inbox[0] = p;
            dsp_process_quantum(1);
            for _ in 0..8 {
                dsp_process_quantum(0);
            }
            let total_n = ((0.10 * sr) as usize).max(2048);
            let quanta = total_n.div_ceil(128);
            let mut crossings = 0usize;
            let mut prev = 0.0f32;
            for _ in 0..quanta {
                dsp_process_quantum(0);
                // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
                let ol = unsafe { core::slice::from_raw_parts(dsp_out_l_ptr(), 128) };
                for &s in ol {
                    if prev <= 0.0 && s > 0.0 {
                        crossings += 1;
                    }
                    prev = s;
                }
            }
            let measured_hz = (crossings as f32 / (quanta * 128) as f32) * sr;
            assert!(
                (measured_hz - 1000.0).abs() < 25.0,
                "1000 Hz source at sr={sr} Hz must render ~1000 Hz, got {measured_hz:.1} Hz"
            );
        }

        // 2. Verify Occlusion SVF cutoff <= 500 Hz at 192 kHz (702 Hz must be heavily attenuated <= -10 dB!)
        let measure_192k_tone = |freq_hz: f32| -> f32 {
            dsp_init(192_000.0);
            let off = dsp_user_slab_offset();
            let frames = 16_384u32;
            // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
            unsafe {
                let dst = core::slice::from_raw_parts_mut(
                    dsp_slab_ptr().add(off as usize) as *mut f32,
                    frames as usize,
                );
                for (i, s) in dst.iter_mut().enumerate() {
                    *s = 0.5 * (core::f32::consts::TAU * freq_hz * (i as f32 / 192_000.0)).sin();
                }
            }
            assert_eq!(
                dsp_commit_asset_direct(81, off, frames, 0, frames, 192_000, enc),
                1
            );
            // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
            let inbox = unsafe { core::slice::from_raw_parts_mut(dsp_inbox_ptr(), 1) };
            let mut p = make_play_packet(
                1,
                81,
                AUDIO_BUS_COMBAT,
                4,
                true,
                true,
                [0.0, 0.0, -1.5],
                1.0,
                0.0,
                1.0,
                0.0,
            );
            p.payload.voice.fade_samples_u16 = 16;
            inbox[0] = p;
            dsp_process_quantum(1);
            for _ in 0..32 {
                dsp_process_quantum(0);
            }
            let mut energy = 0.0f32;
            for _ in 0..32 {
                dsp_process_quantum(0);
                // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
                let ol = unsafe { core::slice::from_raw_parts(dsp_out_l_ptr(), 128) };
                for &s in ol {
                    energy += s * s;
                }
            }
            10.0 * (energy / (32.0 * 128.0) + 1.0e-18).log10()
        };
        let ref_db = measure_192k_tone(40.0);
        let occ_351_db = measure_192k_tone(351.0) - ref_db;
        let occ_702_db = measure_192k_tone(702.0) - ref_db;
        assert!(
            (-5.0..=-1.5).contains(&occ_351_db) && occ_702_db < -10.0,
            "At 192 kHz, Occlusion SVF must maintain 351 Hz cutoff (-3dB): @351Hz={occ_351_db:.2}dB, @702Hz={occ_702_db:.2}dB"
        );
    }

    #[cfg(all(feature = "c-abi", feature = "procedural-bank"))]
    #[test]
    fn master_mute_silences_reverb_completely_and_preserves_bus_gains_on_unmute() {
        let _guard = C_ABI_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        dsp_init(48_000.0);

        // Set Music bus = 0.25, Dialogue bus = 0.80, then mute Master (bus=5) -> 0.0
        // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
        let inbox = unsafe { core::slice::from_raw_parts_mut(dsp_inbox_ptr(), 3) };
        inbox[0] = make_bus_gain_packet(AUDIO_BUS_MUSIC, 0.25);
        inbox[1] = make_bus_gain_packet(AUDIO_BUS_DIALOGUE, 0.80);
        inbox[2] = make_bus_gain_packet(AUDIO_BUS_MASTER, 0.0);
        dsp_process_quantum(3);
        // Settle SR-invariant `tau = 10 ms` exponential faders to exact targets (`~125 ms` = 48 quanta)
        for _ in 0..48 {
            dsp_process_quantum(0);
        }

        // Play loud 3D voice with full reverb send while Master is muted
        // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
        let inbox2 = unsafe { core::slice::from_raw_parts_mut(dsp_inbox_ptr(), 1) };
        inbox2[0] = make_play_packet(
            1,
            ASSET_SFX_RIFLE_SHOT,
            AUDIO_BUS_COMBAT,
            4,
            false,
            true,
            [0.0, 0.0, -2.0],
            1.0,
            0.0,
            0.0,
            1.0,
        );
        dsp_process_quantum(1);
        let mut max_muted = 0.0f32;
        for _ in 0..24 {
            dsp_process_quantum(0);
            // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
            let ol = unsafe { core::slice::from_raw_parts(dsp_out_l_ptr(), 128) };
            // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
            let or = unsafe { core::slice::from_raw_parts(dsp_out_r_ptr(), 128) };
            for i in 0..128 {
                max_muted = max_muted.max(ol[i].abs()).max(or[i].abs());
            }
        }
        assert_eq!(
            max_muted, 0.0,
            "Master mute (bus=5, gain=0.0) must output exact 0.0 including FDN reverb, got {max_muted}"
        );

        // Unmute Master -> 1.0 and verify Music (0.25) and Dialogue (0.80) bus gains were NOT clobbered!
        // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
        let inbox3 = unsafe { core::slice::from_raw_parts_mut(dsp_inbox_ptr(), 1) };
        inbox3[0] = make_bus_gain_packet(AUDIO_BUS_MASTER, 1.0);
        dsp_process_quantum(1);
        // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
        unsafe {
            let eng = &*DSP_ENGINE.0.get();
            assert!((eng.mixer.bus_gain_target[AUDIO_BUS_MUSIC as usize] - 0.25).abs() < 1e-4);
            assert!((eng.mixer.bus_gain_target[AUDIO_BUS_DIALOGUE as usize] - 0.80).abs() < 1e-4);
            assert!((eng.mixer.master_gain_target - 1.0).abs() < 1e-4);
        }
    }

    #[cfg(feature = "c-abi")]
    #[test]
    fn sub_region_loop_preserves_intro_waveform_under_fractional_pitch() {
        let _guard = C_ABI_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        dsp_init(48_000.0);
        let off = dsp_user_slab_offset();
        let total = 2000u32;
        // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
        unsafe {
            let dst = core::slice::from_raw_parts_mut(
                dsp_slab_ptr().add(off as usize) as *mut f32,
                total as usize,
            );
            // Intro [0..1000] = flat +0.25; Loop [1000..2000] = -0.90 (huge contrast at end_limit - 1!)
            for sample in &mut dst[0..1000] {
                *sample = 0.25;
            }
            for sample in &mut dst[1000..2000] {
                *sample = -0.90;
            }
        }
        let enc = 1 | ((AUDIO_FMT_PCM_F32 as u16) << 4) | (0xFF << 8);
        assert_eq!(
            dsp_commit_asset_direct(90, off, total, 1000, 2000, 48_000, enc),
            1
        );

        // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
        let inbox = unsafe { core::slice::from_raw_parts_mut(dsp_inbox_ptr(), 1) };
        let mut p = make_play_packet(
            1,
            90,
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
        p.payload.voice.fade_samples_u16 = 16;
        p.payload.voice.pitch_q4_12 = 3_072; // 0.75x fractional pitch
        inbox[0] = p;
        dsp_process_quantum(1);
        dsp_process_quantum(0);
        // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
        let ol = unsafe { core::slice::from_raw_parts(dsp_out_l_ptr(), 128) };
        // Output samples (delayed 72 by limiter) are still solidly inside intro [0..1000] -> must stay +0.25!
        for (idx, &s) in ol[0..96].iter().enumerate() {
            assert!(
                (s - 0.25).abs() < 0.01,
                "Sub-region loop intro corrupted by end_limit-1 wrap at sample {idx}: got {s}"
            );
        }
    }

    #[cfg(feature = "c-abi")]
    #[test]
    fn pcm_i16_decodes_cleanly_and_listener_rotation_swaps_ears() {
        let _guard = C_ABI_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        dsp_init(48_000.0);
        let off = dsp_user_slab_offset();
        let frames = 2048u32;
        // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
        unsafe {
            let dst = core::slice::from_raw_parts_mut(
                dsp_slab_ptr().add(off as usize) as *mut i16,
                frames as usize,
            );
            for (i, s) in dst.iter_mut().enumerate() {
                let v = (core::f32::consts::TAU * 3000.0 * (i as f32 / 48_000.0)).sin();
                *s = (v * 20_000.0) as i16;
            }
        }
        let enc = 1 | ((AUDIO_FMT_PCM_I16 as u16) << 4) | (0xFF << 8);
        assert_eq!(
            dsp_commit_asset_direct(91, off, frames, 0, frames, 48_000, enc),
            1
        );

        // Emitter at world Left `[-4, 0, -1]`, listener facing +Z (180 deg Y rotation -> quat [0, 1, 0, 0])
        // After 180-deg yaw rotation, world Left `[-4, 0, -1]` is now on the listener's RIGHT ear!
        // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
        let inbox = unsafe { core::slice::from_raw_parts_mut(dsp_inbox_ptr(), 2) };
        inbox[0] = AudioCommandPacket {
            opcode: AUDIO_OP_SET_LISTENER_ROT,
            bus_and_flags: 0,
            voice_id: 0,
            asset_or_tick: 1,
            payload: AudioCommandPayload {
                rot: AudioListenerRotPayload {
                    quat_xyzw: [0.0, 1.0, 0.0, 0.0],
                    _reserved: [0; 4],
                },
            },
        };
        inbox[1] = make_play_packet(
            1,
            91,
            AUDIO_BUS_COMBAT,
            4,
            true,
            true,
            [-4.0, 0.0, -1.0],
            1.0,
            0.0,
            0.0,
            0.0,
        );
        dsp_process_quantum(2);
        let mut e_l = 0.0f32;
        let mut e_r = 0.0f32;
        for _ in 0..8 {
            dsp_process_quantum(0);
            // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
            let ol = unsafe { core::slice::from_raw_parts(dsp_out_l_ptr(), 128) };
            // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
            let or = unsafe { core::slice::from_raw_parts(dsp_out_r_ptr(), 128) };
            for i in 0..128 {
                e_l += ol[i] * ol[i];
                e_r += or[i] * or[i];
            }
        }
        assert!(
            e_r > e_l * 3.0 && e_r > 0.1,
            "PCM_I16 + 180deg SetListenerRot must flip world-Left emitter to Right ear: L={e_l}, R={e_r}"
        );
    }

    #[cfg(feature = "c-abi")]
    #[test]
    fn hrtf_pinna_notches_are_realistic_and_consistent_across_48_and_96_khz() {
        let _guard = C_ABI_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let measure_notch_db = |sr: f32, pos: [f32; 3], target_hz: f32| -> f32 {
            dsp_init(sr);
            let off = dsp_user_slab_offset();
            let frames = 256u32;
            // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
            unsafe {
                let dst = core::slice::from_raw_parts_mut(
                    dsp_slab_ptr().add(off as usize) as *mut f32,
                    frames as usize,
                );
                dst.fill(0.0);
                dst[32] = 0.5;
            }
            let enc = 1 | ((AUDIO_FMT_PCM_F32 as u16) << 4) | (0xFF << 8);
            assert_eq!(
                dsp_commit_asset_direct(92, off, frames, 0, 0, sr as u32, enc),
                1
            );
            // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
            let inbox = unsafe { core::slice::from_raw_parts_mut(dsp_inbox_ptr(), 1) };
            let mut p = make_play_packet(
                1,
                92,
                AUDIO_BUS_COMBAT,
                5,
                false,
                true,
                pos,
                1.0,
                0.0,
                0.0,
                0.0,
            );
            p.payload.voice.fade_samples_u16 = 16;
            inbox[0] = p;
            dsp_process_quantum(1);
            let mut ir = Vec::with_capacity(512);
            // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
            ir.extend_from_slice(unsafe { core::slice::from_raw_parts(dsp_out_l_ptr(), 128) });
            for _ in 0..3 {
                dsp_process_quantum(0);
                // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
                ir.extend_from_slice(unsafe { core::slice::from_raw_parts(dsp_out_l_ptr(), 128) });
            }
            let dft_db = |freq: f32| -> f32 {
                let mut re = 0.0f32;
                let mut im = 0.0f32;
                for (n, &s) in ir.iter().enumerate() {
                    let a = core::f32::consts::TAU * freq * (n as f32) / sr;
                    re += s * a.cos();
                    im -= s * a.sin();
                }
                20.0 * (re.hypot(im) + 1.0e-12).log10()
            };
            dft_db(target_hz) - dft_db(500.0)
        };

        let n48 = measure_notch_db(48_000.0, [0.0, 0.0, -4.0], 7_800.0);
        let n96 = measure_notch_db(96_000.0, [0.0, 0.0, -4.0], 7_800.0);
        assert!(
            n48 < -6.5 && n96 < -6.5,
            "Minimum-phase HRIR level pinna notch @ 7.8 kHz must exceed -6.5 dB: 48k={n48:.2}dB, 96k={n96:.2}dB"
        );
        assert!(
            (n48 - n96).abs() < 2.5,
            "HRIR pinna notch must stay consistent across 48/96 kHz: 48k={n48:.2}dB, 96k={n96:.2}dB"
        );
    }

    #[cfg(all(feature = "c-abi", feature = "procedural-bank"))]
    #[test]
    fn internal_dsp_engine_state_has_zero_active_subnormals_during_gain_and_fdn_decay() {
        let _guard = C_ABI_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        dsp_init(48_000.0);

        // Start 16 looping 3D voices panned left with reverb, then decay to gain=0.0 & centered (staying active!)
        // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
        let inbox = unsafe { core::slice::from_raw_parts_mut(dsp_inbox_ptr(), 16) };
        for (v, slot) in inbox.iter_mut().enumerate() {
            *slot = make_play_packet(
                (v as u16) + 1,
                ASSET_MUSIC_COMBAT_STEM,
                AUDIO_BUS_COMBAT,
                4,
                true,
                true,
                [-3.0, 0.0, -2.0],
                1.0,
                0.2,
                0.1,
                0.8,
            );
        }
        dsp_process_quantum(16);
        for _ in 0..20 {
            dsp_process_quantum(0);
        }

        // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
        let inbox2 = unsafe { core::slice::from_raw_parts_mut(dsp_inbox_ptr(), 16) };
        for (v, slot) in inbox2.iter_mut().enumerate() {
            let mut p = make_play_packet(
                (v as u16) + 1,
                ASSET_MUSIC_COMBAT_STEM,
                AUDIO_BUS_COMBAT,
                4,
                true,
                true,
                [0.0, 0.0, -2.0],
                0.0,
                0.0,
                0.0,
                0.0,
            );
            p.opcode = AUDIO_OP_UPDATE_VOICE_SPATIAL;
            *slot = p;
        }
        dsp_process_quantum(16);

        // Run ~1.2s (450 quanta) right through the old 1.12s subnormal window!
        for _ in 0..450 {
            dsp_process_quantum(0);
        }

        let is_subnormal = |x: f32| -> bool { x != 0.0 && x.abs() < f32::MIN_POSITIVE };
        // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
        unsafe {
            let eng = &*DSP_ENGINE.0.get();
            for b in &eng.batches {
                for li in 0..4 {
                    assert!(!is_subnormal(b.gain_l_curr[li]), "subnormal gain_l_curr");
                    assert!(!is_subnormal(b.gain_r_curr[li]), "subnormal gain_r_curr");
                    assert!(!is_subnormal(b.rev_curr[li]), "subnormal rev_curr");
                    assert!(
                        !is_subnormal(b.shadow_mix_l_curr[li]),
                        "subnormal shadow_mix_l_curr"
                    );
                    assert!(
                        !is_subnormal(b.shadow_mix_r_curr[li]),
                        "subnormal shadow_mix_r_curr"
                    );
                    assert!(!is_subnormal(b.shadow_lp_l[li]), "subnormal shadow_lp_l");
                    assert!(!is_subnormal(b.shadow_lp_r[li]), "subnormal shadow_lp_r");
                    assert!(!is_subnormal(b.svf.ic1eq[li]), "subnormal svf.ic1eq");
                    assert!(!is_subnormal(b.svf.ic2eq[li]), "subnormal svf.ic2eq");
                    for ear in 0..2 {
                        for st in 0..3 {
                            assert!(
                                !is_subnormal(b.hrtf_state[li].ic1[ear][st]),
                                "subnormal hrtf ic1"
                            );
                            assert!(
                                !is_subnormal(b.hrtf_state[li].ic2[ear][st]),
                                "subnormal hrtf ic2"
                            );
                        }
                    }
                }
            }
        }
    }

    #[cfg(feature = "c-abi")]
    #[test]
    fn sample_rates_8khz_and_16khz_preserve_unmuffled_3d_passband_and_attenuate_aliasing() {
        let _guard = C_ABI_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let enc = 1 | ((AUDIO_FMT_PCM_F32 as u16) << 4) | (0xFF << 8);

        // 1. A 2,000 Hz 48 kHz 3D asset played at 8 kHz (step=6) & 16 kHz (step=3) must NOT be muffled
        //    (old post-resampling SVF cap cut 8 kHz down to 560 Hz -> -22 dB loss!).
        let measure_3d_rms_at_sr = |out_sr: f32, tone_hz: f32| -> f32 {
            dsp_init(out_sr);
            let off = dsp_user_slab_offset();
            let frames = 48_000u32;
            // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
            unsafe {
                let dst = core::slice::from_raw_parts_mut(
                    dsp_slab_ptr().add(off as usize) as *mut f32,
                    frames as usize,
                );
                for (i, s) in dst.iter_mut().enumerate() {
                    *s = 0.5 * (core::f32::consts::TAU * tone_hz * (i as f32 / 48_000.0)).sin();
                }
            }
            assert_eq!(
                dsp_commit_asset_direct(100, off, frames, 0, frames, 48_000, enc),
                1
            );
            // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
            let inbox = unsafe { core::slice::from_raw_parts_mut(dsp_inbox_ptr(), 1) };
            let mut p = make_play_packet(
                1,
                100,
                AUDIO_BUS_COMBAT,
                4,
                true,
                true,
                [0.0, 0.0, -1.5],
                1.0,
                0.0,
                0.0,
                0.0,
            );
            p.payload.voice.fade_samples_u16 = 16;
            inbox[0] = p;
            dsp_process_quantum(1);
            for _ in 0..8 {
                dsp_process_quantum(0);
            }
            let mut sum_sq = 0.0f32;
            let mut count = 0usize;
            for _ in 0..8 {
                dsp_process_quantum(0);
                // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
                let ol = unsafe { core::slice::from_raw_parts(dsp_out_l_ptr(), 128) };
                for &s in ol {
                    assert!(s.is_finite());
                    sum_sq += s * s;
                    count += 1;
                }
            }
            (sum_sq / (count as f32)).sqrt()
        };

        let rms_8k_2k = measure_3d_rms_at_sr(8_000.0, 2_000.0);
        let rms_8k_500 = measure_3d_rms_at_sr(8_000.0, 500.0);
        let diff_8k_db = 20.0 * ((rms_8k_2k + 1e-9) / (rms_8k_500 + 1e-9)).log10();
        assert!(
            diff_8k_db > -4.0,
            "At 8 kHz, 2 kHz 3D tone from 48 kHz asset must stay unmuffled (> -4 dB vs 500 Hz), got {diff_8k_db:.2} dB"
        );

        let rms_16k_3k = measure_3d_rms_at_sr(16_000.0, 3_000.0);
        let rms_16k_500 = measure_3d_rms_at_sr(16_000.0, 500.0);
        let diff_16k_db = 20.0 * ((rms_16k_3k + 1e-9) / (rms_16k_500 + 1e-9)).log10();
        assert!(
            diff_16k_db > -4.0,
            "At 16 kHz, 3 kHz 3D tone from 48 kHz asset must stay unmuffled (> -4 dB vs 500 Hz), got {diff_16k_db:.2} dB"
        );

        // 2. Source-domain pre-decimation box filter must strongly reject an 8 kHz tone (fs_out alias) on 8 kHz output!
        let rms_8k_alias = measure_3d_rms_at_sr(8_000.0, 8_000.0);
        let alias_rej_db = 20.0 * ((rms_8k_alias + 1e-9) / (rms_8k_500 + 1e-9)).log10();
        assert!(
            alias_rej_db < -25.0,
            "Pre-decimation filter must suppress 8 kHz alias on 8 kHz output by > 25 dB, got {alias_rej_db:.2} dB"
        );
    }

    #[cfg(feature = "c-abi")]
    #[test]
    fn hrtf_biquad_preserves_192khz_torso_boost_pinna_notch_and_tight_dc_spread() {
        let _guard = C_ABI_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let mut bank = crate::spatial::MagLsHrtfBank::zeroed();

        for &sr in &[8_000.0f32, 16_000.0, 48_000.0, 96_000.0, 192_000.0] {
            bank.init(sr);
            let mut min_dc_db = f32::MAX;
            let mut max_dc_db = f32::MIN;
            for bin_targets in &bank.targets {
                for ear_target in bin_targets {
                    // For Cytomic Bell SVF, exact DC gain is 1.0, so overall DC gain == lf_norm!
                    let dc_db = 20.0 * ear_target.lf_norm.log10();
                    min_dc_db = min_dc_db.min(dc_db);
                    max_dc_db = max_dc_db.max(dc_db);
                }
            }
            assert!(
                (max_dc_db - min_dc_db) <= 0.15 && max_dc_db.abs() <= 0.15 && min_dc_db.abs() <= 0.15,
                "Direct 3-biquad HRIR DC/LF spread at {sr} Hz must stay within +/-0.15 dB, got [{min_dc_db:+.3}, {max_dc_db:+.3}] dB"
            );
        }

        // Verify 192 kHz impulse response preserves BOTH +1.8 kHz Low torso boost AND 7.8 kHz Level pinna notch!
        let measure_192k_hrtf_db = |pos: [f32; 3], target_hz: f32| -> f32 {
            dsp_init(192_000.0);
            let off = dsp_user_slab_offset();
            let frames = 1024u32;
            // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
            unsafe {
                let dst = core::slice::from_raw_parts_mut(
                    dsp_slab_ptr().add(off as usize) as *mut f32,
                    frames as usize,
                );
                dst.fill(0.0);
                dst[64] = 0.5;
            }
            let enc = 1 | ((AUDIO_FMT_PCM_F32 as u16) << 4) | (0xFF << 8);
            assert_eq!(
                dsp_commit_asset_direct(101, off, frames, 0, 0, 192_000, enc),
                1
            );
            // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
            let inbox = unsafe { core::slice::from_raw_parts_mut(dsp_inbox_ptr(), 1) };
            let mut p = make_play_packet(
                1,
                101,
                AUDIO_BUS_COMBAT,
                5,
                false,
                true,
                pos,
                1.0,
                0.0,
                0.0,
                0.0,
            );
            p.payload.voice.fade_samples_u16 = 16;
            inbox[0] = p;
            dsp_process_quantum(1);
            let mut ir = Vec::with_capacity(2048);
            // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
            ir.extend_from_slice(unsafe { core::slice::from_raw_parts(dsp_out_l_ptr(), 128) });
            for _ in 0..15 {
                dsp_process_quantum(0);
                // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
                ir.extend_from_slice(unsafe { core::slice::from_raw_parts(dsp_out_l_ptr(), 128) });
            }
            let dft_db = |freq: f32| -> f32 {
                let mut re = 0.0f32;
                let mut im = 0.0f32;
                for (n, &s) in ir.iter().enumerate() {
                    let a = core::f32::consts::TAU * freq * (n as f32) / 192_000.0;
                    re += s * a.cos();
                    im -= s * a.sin();
                }
                20.0 * (re.hypot(im) + 1.0e-12).log10()
            };
            dft_db(target_hz) - dft_db(200.0)
        };

        let torso_192k = measure_192k_hrtf_db([0.0, -4.0, -4.0], 1_800.0);
        let notch_192k = measure_192k_hrtf_db([0.0, 0.0, -4.0], 7_800.0);
        assert!(
            torso_192k > 1.5,
            "192 kHz Low-elevation HRIR must preserve +1.8 kHz torso boost (> +1.5 dB vs 200 Hz), got {torso_192k:+.2} dB"
        );
        assert!(
            notch_192k < -7.0,
            "192 kHz Level HRIR must preserve 7.8 kHz pinna notch (< -7.0 dB vs 200 Hz), got {notch_192k:+.2} dB"
        );
    }

    #[cfg(feature = "c-abi")]
    #[test]
    fn limiter_enforces_true_peak_ceiling_across_8khz_48khz_and_192khz_and_extreme_spikes() {
        let _guard = C_ABI_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let mut lim = crate::reverb_limiter::LookaheadBrickwallLimiter::zeroed();

        // Verify BS.1770-4 Annex 2 adaptive oversampling across 8k / 44.1k / 48k (4x), 96k (2x), 192k (1x)
        let cases: &[(f32, u8, f32)] = &[
            (8_000.0, 4, 0.25),    // fs/4 = 2 kHz
            (44_100.0, 4, 0.25),   // fs/4 = 11.025 kHz
            (48_000.0, 4, 0.25),   // fs/4 = 12 kHz
            (96_000.0, 2, 0.25),   // fs/4 = 24 kHz
            (192_000.0, 1, 0.125), // fs/8 = 24 kHz (full audio bandwidth at 192 kHz)
        ];

        for &(sr, expected_os, carrier_ratio) in cases {
            lim.init(sr);
            assert_eq!(
                lim.oversample_factor(),
                expected_os,
                "Expected BS.1770-4 Annex 2 oversample_factor={expected_os} at {sr} Hz"
            );
            let mut in_l = [0.0f32; 128];
            let mut in_r = [0.0f32; 128];
            let mut out_l = [0.0f32; 128];
            let mut out_r = [0.0f32; 128];
            let mut cap = Vec::with_capacity(1280);

            for q in 0..10 {
                for n in 0..128 {
                    let g_idx = q * 128 + n;
                    let v = if (120..140).contains(&g_idx) {
                        100_000.0 // Extreme +100 dBFS spike straddling quantum 0 -> 1 boundary!
                    } else if g_idx >= 140 {
                        2.0 * (core::f32::consts::TAU * carrier_ratio * (g_idx as f32)
                            + core::f32::consts::FRAC_PI_4)
                            .sin()
                    } else {
                        0.0
                    };
                    in_l[n] = v;
                    in_r[n] = v;
                }
                lim.process_quantum_128(&in_l, &in_r, &mut out_l, &mut out_r);
                cap.extend_from_slice(&out_l);
            }

            let mut tp = 0.0f32;
            for idx in 48..(cap.len() - 48) {
                for sub in 0..16 {
                    let f = (sub as f32) / 16.0;
                    let mut acc = 0.0f32;
                    for m in -20i32..=20i32 {
                        let x = (m as f32) - f;
                        let sinc = if x.abs() < 1e-6 {
                            1.0
                        } else {
                            (core::f32::consts::PI * x).sin() / (core::f32::consts::PI * x)
                        };
                        let win = 0.54 + 0.46 * (core::f32::consts::PI * x / 20.0).cos();
                        acc += cap[(idx as i32 + m) as usize] * sinc * win;
                    }
                    tp = tp.max(acc.abs());
                }
            }
            assert!(
                tp <= 0.968,
                "Limiter ({expected_os}x) 16x true peak at {sr} Hz exceeded -0.28 dBTP (0.968): got {tp:.5}"
            );
        }
    }

    #[cfg(all(feature = "c-abi", feature = "procedural-bank"))]
    #[test]
    fn priority_tier_protects_higher_priority_voices_from_stealing() {
        let _guard = C_ABI_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        dsp_init(48_000.0);

        // Fill all 64 primary slots with priority_tier = 5 voices (voice IDs 1..=64)
        // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
        let inbox = unsafe { core::slice::from_raw_parts_mut(dsp_inbox_ptr(), 64) };
        for (i, slot) in inbox.iter_mut().enumerate() {
            *slot = make_play_packet(
                (i as u16) + 1,
                ASSET_MUSIC_COMBAT_STEM,
                AUDIO_BUS_DIALOGUE,
                5,
                true,
                false,
                [0.0; 3],
                0.5,
                0.0,
                0.0,
                0.0,
            );
        }
        dsp_process_quantum(64);
        assert_eq!(dsp_active_voice_count(), 64);

        // Attempt to play a lower-priority voice (priority_tier = 2, voice_id = 999) -> MUST be rejected!
        // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
        let inbox2 = unsafe { core::slice::from_raw_parts_mut(dsp_inbox_ptr(), 1) };
        inbox2[0] = make_play_packet(
            999,
            ASSET_SFX_RIFLE_SHOT,
            AUDIO_BUS_AMBIENCE,
            2,
            true,
            false,
            [0.0; 3],
            1.0,
            0.0,
            0.0,
            0.0,
        );
        dsp_process_quantum(1);
        // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
        unsafe {
            let eng = &*DSP_ENGINE.0.get();
            assert_eq!(
                eng.voice_id_to_slot[999], 0,
                "Lower priority_tier=2 voice must NOT steal any priority_tier=5 voice!"
            );
            for (id, &slot) in eng.voice_id_to_slot.iter().enumerate().take(65).skip(1) {
                assert_ne!(slot, 0, "High-priority voice {id} must remain intact");
            }
        }
    }

    #[cfg(feature = "c-abi")]
    #[test]
    fn stereo_ima_adpcm_corrupt_step_idx_and_sub_region_loop_decode_safely() {
        let _guard = C_ABI_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        dsp_init(48_000.0);
        let off = dsp_user_slab_offset();
        let num_blocks = 4usize; // 256 frames stereo -> 4 * 2 * 36 = 288 bytes
        let total_frames = (num_blocks * 64) as u32;

        let mut ch_l = vec![0i16; total_frames as usize];
        let mut ch_r = vec![0i16; total_frames as usize];
        for i in 0..(total_frames as usize) {
            ch_l[i] =
                (crate::math::fast_sin(core::f32::consts::TAU * 500.0 * (i as f32 / 48_000.0))
                    * 22_000.0) as i16;
            ch_r[i] = 0; // Silence on R -> proves L/R stereo channel separation!
        }

        // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
        unsafe {
            let slab_bytes = core::slice::from_raw_parts_mut(
                dsp_slab_ptr().add(off as usize),
                num_blocks * 2 * IMA_ADPCM_BLOCK_BYTES,
            );
            for b in 0..num_blocks {
                let mut blk_l = [0u8; IMA_ADPCM_BLOCK_BYTES];
                let mut blk_r = [0u8; IMA_ADPCM_BLOCK_BYTES];
                encode_ima_adpcm_block_64(&ch_l[b * 64..(b + 1) * 64], &mut blk_l);
                encode_ima_adpcm_block_64(&ch_r[b * 64..(b + 1) * 64], &mut blk_r);
                let base_l = (b * 2) * IMA_ADPCM_BLOCK_BYTES;
                let base_r = (b * 2 + 1) * IMA_ADPCM_BLOCK_BYTES;
                slab_bytes[base_l..base_l + IMA_ADPCM_BLOCK_BYTES].copy_from_slice(&blk_l);
                slab_bytes[base_r..base_r + IMA_ADPCM_BLOCK_BYTES].copy_from_slice(&blk_r);
            }
        }
        let enc_stereo = 2 | ((AUDIO_FMT_IMA_ADPCM as u16) << 4) | (0xFF << 8);
        assert_eq!(
            dsp_commit_asset_direct(110, off, total_frames, 64, total_frames, 48_000, enc_stereo),
            1
        );

        // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
        let inbox = unsafe { core::slice::from_raw_parts_mut(dsp_inbox_ptr(), 1) };
        let mut p = make_play_packet(
            1,
            110,
            AUDIO_BUS_MUSIC,
            4,
            true,
            false,
            [0.0; 3],
            1.0,
            0.0,
            0.0,
            0.0,
        );
        p.payload.voice.fade_samples_u16 = 16;
        p.payload.voice.pitch_q4_12 = 4352; // 1.0625x fractional pitch
        inbox[0] = p;
        dsp_process_quantum(1);
        let mut e_l = 0.0f32;
        let mut e_r = 0.0f32;
        for _ in 0..4 {
            dsp_process_quantum(0);
            // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
            let ol = unsafe { core::slice::from_raw_parts(dsp_out_l_ptr(), 128) };
            // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
            let or = unsafe { core::slice::from_raw_parts(dsp_out_r_ptr(), 128) };
            for i in 0..128 {
                assert!(ol[i].is_finite() && or[i].is_finite());
                e_l += ol[i] * ol[i];
                e_r += or[i] * or[i];
            }
        }
        assert!(
            e_l > 20.0 && e_r < 1.0e-5,
            "Stereo IMA-ADPCM must decode L cleanly while keeping silent R at 0: L={e_l}, R={e_r}"
        );

        // Corrupt IMA-ADPCM block (step_idx = 255, all 0xFF nibbles) must never panic or emit NaN/Inf!
        let corrupt_off = ((off as usize) + 1024 + 63) & !63;
        // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
        unsafe {
            let dst = core::slice::from_raw_parts_mut(
                dsp_slab_ptr().add(corrupt_off),
                IMA_ADPCM_BLOCK_BYTES,
            );
            dst.fill(0xFF);
        }
        let enc_mono = 1 | ((AUDIO_FMT_IMA_ADPCM as u16) << 4) | (0xFF << 8);
        assert_eq!(
            dsp_commit_asset_direct(111, corrupt_off as u32, 64, 0, 64, 48_000, enc_mono),
            1
        );
        // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
        let inbox2 = unsafe { core::slice::from_raw_parts_mut(dsp_inbox_ptr(), 1) };
        inbox2[0] = make_play_packet(
            2,
            111,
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
        dsp_process_quantum(1);
        for _ in 0..3 {
            dsp_process_quantum(0);
            // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
            let ol = unsafe { core::slice::from_raw_parts(dsp_out_l_ptr(), 128) };
            assert!(ol.iter().all(|s| s.is_finite()));
        }
    }

    #[cfg(all(feature = "c-abi", feature = "procedural-bank"))]
    #[test]
    fn combat_bus_2400hz_notch_carves_under_dialogue_and_reverb_send_interpolates_without_lag() {
        let _guard = C_ABI_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let enc = 1 | ((AUDIO_FMT_PCM_F32 as u16) << 4) | (0xFF << 8);

        // 1. Measure 2.4 kHz vs 400 Hz on P2 Combat with and without P0 Dialogue active
        let run_combat_tone = |freq_hz: f32, with_dialogue: bool| -> f32 {
            dsp_init(48_000.0);
            let off = dsp_user_slab_offset();
            let frames = 4096u32;
            // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
            unsafe {
                let dst = core::slice::from_raw_parts_mut(
                    dsp_slab_ptr().add(off as usize) as *mut f32,
                    frames as usize,
                );
                for (i, s) in dst.iter_mut().enumerate() {
                    *s = 0.2 * (core::f32::consts::TAU * freq_hz * (i as f32 / 48_000.0)).sin();
                }
            }
            assert_eq!(
                dsp_commit_asset_direct(120, off, frames, 0, frames, 48_000, enc),
                1
            );
            // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
            let inbox = unsafe { core::slice::from_raw_parts_mut(dsp_inbox_ptr(), 3) };
            let mut p_c = make_play_packet(
                1,
                120,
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
            p_c.payload.voice.fade_samples_u16 = 16;
            inbox[0] = p_c;
            if with_dialogue {
                // Keep combined peak < 0.708 limiter soft-knee so we isolate pure 2.4 kHz notch response
                inbox[1] = make_play_packet(
                    2,
                    ASSET_VO_SYNTH_DIALOGUE,
                    AUDIO_BUS_DIALOGUE,
                    5,
                    false,
                    false,
                    [0.0; 3],
                    0.45,
                    0.0,
                    0.0,
                    0.0,
                );
                dsp_process_quantum(2);
            } else {
                dsp_process_quantum(1);
            }
            // Wait 0.52s (~195 quanta): Dialogue (0.50s) has just ended while 250ms notch release still holds!
            for _ in 0..195 {
                dsp_process_quantum(0);
            }
            let mut energy = 0.0f32;
            for _ in 0..8 {
                dsp_process_quantum(0);
                // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
                let ol = unsafe { core::slice::from_raw_parts(dsp_out_l_ptr(), 128) };
                for &s in ol {
                    energy += s * s;
                }
            }
            10.0 * (energy / (8.0 * 128.0) + 1e-18).log10()
        };

        let c_2400_open = run_combat_tone(2_400.0, false);
        let c_2400_carved = run_combat_tone(2_400.0, true);
        let c_400_open = run_combat_tone(400.0, false);
        let c_400_carved = run_combat_tone(400.0, true);
        assert!(
            (c_2400_open - c_2400_carved) > 2.0,
            "Dialogue must carve >= 2.0 dB @ 2.4 kHz on Combat bus: open={c_2400_open:.2}dB, carved={c_2400_carved:.2}dB"
        );
        assert!(
            (c_400_open - c_400_carved).abs() < 0.8,
            "2.4 kHz notch must leave 400 Hz Combat bass untouched (< 0.8 dB delta): open={c_400_open:.2}dB, carved={c_400_carved:.2}dB"
        );

        // 2. Verify reverb send responds immediately on the SAME quantum a bus gain changes (zero 1-quantum lag!)
        //    and converges cleanly to exact 0.0 via the SR-invariant `tau = 10 ms` exponential fader.
        dsp_init(48_000.0);
        let off = dsp_user_slab_offset();
        // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
        unsafe {
            let dst =
                core::slice::from_raw_parts_mut(dsp_slab_ptr().add(off as usize) as *mut f32, 512);
            dst.fill(0.5);
        }
        assert_eq!(
            dsp_commit_asset_direct(121, off, 512, 0, 512, 48_000, enc),
            1
        );
        // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
        let inbox = unsafe { core::slice::from_raw_parts_mut(dsp_inbox_ptr(), 2) };
        inbox[0] = make_bus_gain_packet(AUDIO_BUS_COMBAT, 0.0);
        let mut p_rev = make_play_packet(
            10,
            121,
            AUDIO_BUS_COMBAT,
            4,
            true,
            false,
            [0.0; 3],
            1.0,
            0.0,
            0.0,
            1.0,
        );
        p_rev.payload.voice.fade_samples_u16 = 16;
        inbox[1] = p_rev;
        dsp_process_quantum(2);
        // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
        unsafe {
            let eng = &*DSP_ENGINE.0.get();
            // After attack (sample 16), reverb_send must already be decaying smoothly across quantum 0
            // (`g(127) / g(16) = exp(-111 / 480) = 0.793`) with zero 1-quantum lag!
            assert!(
                eng.mixer.reverb_send[127] < eng.mixer.reverb_send[16] * 0.85,
                "Reverb send must decay smoothly inside quantum 0 when bus is muted: s16={}, s127={}",
                eng.mixer.reverb_send[16],
                eng.mixer.reverb_send[127]
            );
        }
        for _ in 0..48 {
            dsp_process_quantum(0);
        }
        // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
        unsafe {
            let eng = &*DSP_ENGINE.0.get();
            assert!(
                eng.mixer.reverb_send[127].abs() < 1.0e-5,
                "Reverb send must settle to 0.0 after 10 ms exponential fader decay: got {}",
                eng.mixer.reverb_send[127]
            );
        }
    }

    #[cfg(feature = "c-abi")]
    #[test]
    fn stream_refill_mask_and_streaming_underrun_telemetry_fire_accurately() {
        let _guard = C_ABI_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        dsp_init(48_000.0);
        let off = dsp_user_slab_offset();
        let frames = 256u32; // < 1.0s (48,000 frames) -> triggers stream_refill_mask immediately!
                             // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
        unsafe {
            let dst = core::slice::from_raw_parts_mut(
                dsp_slab_ptr().add(off as usize) as *mut f32,
                frames as usize,
            );
            dst.fill(0.25);
        }
        let stream_slot = 2u16;
        let enc = 1 | ((AUDIO_FMT_PCM_F32 as u16) << 4) | (stream_slot << 8);
        assert_eq!(
            dsp_commit_asset_direct(130, off, frames, 0, 0, 48_000, enc),
            1
        );

        // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
        let inbox = unsafe { core::slice::from_raw_parts_mut(dsp_inbox_ptr(), 1) };
        inbox[0] = make_play_packet(
            5,
            130,
            AUDIO_BUS_MUSIC,
            4,
            false,
            false,
            [0.0; 3],
            1.0,
            0.0,
            0.0,
            0.0,
        );
        dsp_process_quantum(1);
        // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
        let telem = unsafe { &*dsp_telemetry_ptr() };
        assert_ne!(
            telem.load_stream_refill_mask() & (1 << 2),
            0,
            "Streaming asset with < 1.0s remaining must assert stream_refill_mask bit 2"
        );
        // Drain past 256 frames -> one-shot streaming slot EOF increments underrun_count!
        dsp_process_quantum(0);
        dsp_process_quantum(0);
        assert!(
            telem.load_underrun_count() >= 1,
            "Exhausting streaming slot must increment underrun_count"
        );
    }

    #[test]
    fn stereo_bell_svf_set_bell_recomputes_on_center_q_and_sr_changes() {
        let mut bell = crate::svf::StereoBellSvf::new();
        let inv_48k = 1.0 / 48_000.0;
        let measure_resp_at = |b: &mut crate::svf::StereoBellSvf, freq: f32, sr: f32| -> f32 {
            // Reset filter by settling on tone
            let mut sum_sq = 0.0f32;
            for n in 0..1024 {
                let x = (core::f32::consts::TAU * freq * (n as f32 / sr)).sin();
                let y = b.process_mono_sample(x);
                if n >= 512 {
                    sum_sq += y * y;
                }
            }
            (sum_sq / 512.0).sqrt()
        };

        bell.set_bell(1_000.0, 2.0, -9.0, inv_48k);
        let r_1k_before = measure_resp_at(&mut bell, 1_000.0, 48_000.0);
        let r_4k_before = measure_resp_at(&mut bell, 4_000.0, 48_000.0);
        assert!(r_1k_before < r_4k_before * 0.55);

        // Change ONLY center_hz (1 kHz -> 4 kHz) keeping gain_db == -9.0 unchanged!
        bell.set_bell(4_000.0, 2.0, -9.0, inv_48k);
        let r_1k_after = measure_resp_at(&mut bell, 1_000.0, 48_000.0);
        let r_4k_after = measure_resp_at(&mut bell, 4_000.0, 48_000.0);
        assert!(
            r_4k_after < r_1k_after * 0.55,
            "StereoBellSvf::set_bell must recompute when center_hz changes with same gain_db: @1k={r_1k_after}, @4k={r_4k_after}"
        );

        // Change ONLY inv_sample_rate (48 kHz -> 96 kHz) with same center_hz=4 kHz, q=2.0, gain_db=-9.0!
        bell.set_bell(4_000.0, 2.0, -9.0, 1.0 / 96_000.0);
        let r_4k_96k = measure_resp_at(&mut bell, 4_000.0, 96_000.0);
        let r_8k_96k = measure_resp_at(&mut bell, 8_000.0, 96_000.0);
        assert!(
            r_4k_96k < r_8k_96k * 0.60,
            "StereoBellSvf::set_bell must recompute when inv_sample_rate changes: @4k={r_4k_96k}, @8k={r_8k_96k}"
        );
    }

    #[cfg(feature = "c-abi")]
    #[test]
    fn exact_s15_eof_deactivates_cleanly_without_phantom_spike_or_double_underrun() {
        let _guard = C_ABI_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let stream_enc = 1 | ((AUDIO_FMT_PCM_F32 as u16) << 4) | (1u16 << 8);

        // 1. 3D one-shot at 48 kHz (`frames = 15`, `eof_tail_drain_samples = 161` -> ends on exact s == 15)
        //    and 192 kHz (`frames = 16`, `eof_tail_drain_samples = 512` -> ends on exact s == 15)
        for &(sr, frames) in &[(48_000.0f32, 15u32), (192_000.0f32, 16u32)] {
            dsp_init(sr);
            let off = dsp_user_slab_offset();
            // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
            unsafe {
                let dst = core::slice::from_raw_parts_mut(
                    dsp_slab_ptr().add(off as usize) as *mut f32,
                    frames as usize,
                );
                dst.fill(0.5);
            }
            assert_eq!(
                dsp_commit_asset_direct(140, off, frames, 0, 0, sr as u32, stream_enc),
                1
            );
            // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
            let inbox = unsafe { core::slice::from_raw_parts_mut(dsp_inbox_ptr(), 1) };
            let mut p = make_play_packet(
                1,
                140,
                AUDIO_BUS_COMBAT,
                4,
                false,
                true,
                [0.0, 0.0, -1.5],
                1.0,
                0.0,
                0.0,
                0.0,
            );
            p.payload.voice.fade_samples_u16 = 4;
            inbox[0] = p;
            dsp_process_quantum(1);

            let mut out = Vec::with_capacity(12 * 128);
            // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
            out.extend_from_slice(unsafe { core::slice::from_raw_parts(dsp_out_l_ptr(), 128) });
            for _ in 0..11 {
                dsp_process_quantum(0);
                // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
                out.extend_from_slice(unsafe { core::slice::from_raw_parts(dsp_out_l_ptr(), 128) });
            }

            // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
            let telem = unsafe { &*dsp_telemetry_ptr() };
            assert_eq!(
                dsp_active_voice_count(),
                0,
                "3D s==15 EOF at {sr} Hz must deactivate cleanly"
            );
            assert_eq!(
                telem.load_underrun_count(),
                1,
                "3D s==15 EOF at {sr} Hz must increment underrun_count exactly once"
            );
            // After initial asset + tail drain + limiter lookahead, output must stay silent (no phantom spike!)
            let tail_check_start = (frames as usize) + 600;
            let max_late = out[tail_check_start..]
                .iter()
                .fold(0.0f32, |m, &s| m.max(s.abs()));
            assert!(
                max_late < 1.0e-3,
                "3D s==15 EOF at {sr} Hz emitted phantom spike after drain: max_late={max_late}"
            );
        }

        // 2. 2D one-shot at 48 kHz (`16` frames @ 0.25x pitch -> exact 64 samples, ends on s == 15)
        dsp_init(48_000.0);
        let off = dsp_user_slab_offset();
        // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
        unsafe {
            let dst =
                core::slice::from_raw_parts_mut(dsp_slab_ptr().add(off as usize) as *mut f32, 16);
            dst.fill(0.5);
        }
        assert_eq!(
            dsp_commit_asset_direct(141, off, 16, 0, 0, 48_000, stream_enc),
            1
        );
        // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
        let inbox = unsafe { core::slice::from_raw_parts_mut(dsp_inbox_ptr(), 1) };
        let mut p2d = make_play_packet(
            2,
            141,
            AUDIO_BUS_MUSIC,
            4,
            false,
            false,
            [0.0; 3],
            1.0,
            0.0,
            0.0,
            0.0,
        );
        p2d.payload.voice.pitch_q4_12 = 1024; // 0.25x -> 64 output samples
        p2d.payload.voice.fade_samples_u16 = 4;
        inbox[0] = p2d;
        dsp_process_quantum(1);
        assert_eq!(
            dsp_active_voice_count(),
            0,
            "2D s==15 EOF (64 samples) must deactivate inside quantum 0"
        );
        dsp_process_quantum(0);
        // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
        let telem = unsafe { &*dsp_telemetry_ptr() };
        assert_eq!(
            telem.load_underrun_count(),
            1,
            "2D s==15 EOF must increment underrun_count exactly once"
        );
        // Check samples strictly past 64 + 72-sample limiter lookahead (= 136 -> index 8 of quantum 1) are silent
        // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
        let ol_q1 = unsafe { core::slice::from_raw_parts(dsp_out_l_ptr(), 128) };
        let max_post_eof = ol_q1[16..].iter().fold(0.0f32, |m, &s| m.max(s.abs()));
        assert!(
            max_post_eof < 1.0e-5,
            "2D s==15 EOF must not emit extra samples past 64 + lookahead: got {max_post_eof}"
        );
    }

    #[cfg(all(feature = "c-abi", feature = "procedural-bank"))]
    #[test]
    fn low_sample_rate_spatial_update_clamps_log2_fc_target_without_deadband() {
        let _guard = C_ABI_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        dsp_init(8_000.0);
        let max_expected_log2 = crate::math::fast_log2(0.44 * 8_000.0);

        // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
        let inbox = unsafe { core::slice::from_raw_parts_mut(dsp_inbox_ptr(), 2) };
        inbox[0] = make_play_packet(
            1,
            ASSET_MUSIC_COMBAT_STEM,
            AUDIO_BUS_COMBAT,
            4,
            true,
            true,
            [0.0, 0.0, -2.0],
            1.0,
            0.0,
            0.0,
            0.0,
        );
        let mut upd = make_play_packet(
            1,
            0,
            AUDIO_BUS_COMBAT,
            4,
            true,
            true,
            [0.5, 0.0, -2.0],
            1.0,
            0.0,
            0.0,
            0.0,
        );
        upd.opcode = AUDIO_OP_UPDATE_VOICE_SPATIAL;
        inbox[1] = upd;
        dsp_process_quantum(2);

        // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
        unsafe {
            let eng = &*DSP_ENGINE.0.get();
            let target = eng.batches[0].svf.log2_fc_target[0];
            assert!(
                target <= max_expected_log2 + 0.02,
                "8 kHz UpdateVoiceSpatial must keep log2_fc_target clamped to <= {max_expected_log2:.3}, got {target:.3}"
            );
        }

        // Verify obs=1 (~801 Hz) and occ=1 (~351 Hz) cutoffs are preserved identically at 8 kHz!
        let listener = crate::spatial::ListenerState::new();
        let t_obs = crate::spatial::compute_3d_spatial_targets(
            &listener,
            [0.0, 0.0, -1.5],
            1.0,
            1.0,
            0.0,
            0.0,
            8_000.0,
            None,
        );
        let t_occ = crate::spatial::compute_3d_spatial_targets(
            &listener,
            [0.0, 0.0, -1.5],
            1.0,
            0.0,
            1.0,
            0.0,
            8_000.0,
            None,
        );
        let fc_obs = 2.0f32.powf(t_obs.log2_fc_target);
        let fc_occ = 2.0f32.powf(t_occ.log2_fc_target);
        assert!(
            (750.0..=850.0).contains(&fc_obs),
            "8 kHz obs=1 cutoff must stay ~801 Hz, got {fc_obs:.1} Hz"
        );
        assert!(
            (320.0..=380.0).contains(&fc_occ),
            "8 kHz occ=1 cutoff must stay ~351 Hz, got {fc_occ:.1} Hz"
        );
    }

    #[cfg(feature = "c-abi")]
    #[test]
    fn cubic_lagrange_itd_sweep_across_integer_boundaries_has_zero_hop_transient_and_zero_subnormals(
    ) {
        let _guard = C_ABI_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        dsp_init(48_000.0);
        let off = dsp_user_slab_offset();
        let frames = 4096u32;
        // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
        unsafe {
            let dst = core::slice::from_raw_parts_mut(
                dsp_slab_ptr().add(off as usize) as *mut f32,
                frames as usize,
            );
            // 4 kHz pure sinusoid (where old Thiran had integer-boundary transient clicks!)
            for (i, s) in dst.iter_mut().enumerate() {
                *s = 0.5 * (core::f32::consts::TAU * 4_000.0 * (i as f32 / 48_000.0)).sin();
            }
        }
        let enc = 1 | ((AUDIO_FMT_PCM_F32 as u16) << 4) | (0xFF << 8);
        assert_eq!(
            dsp_commit_asset_direct(150, off, frames, 0, frames, 48_000, enc),
            1
        );

        // Start slightly right (ITD ~ 0.8 samples), then sweep across 1.0 and 2.0 integer sample delays!
        // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
        let inbox = unsafe { core::slice::from_raw_parts_mut(dsp_inbox_ptr(), 1) };
        let mut p = make_play_packet(
            1,
            150,
            AUDIO_BUS_COMBAT,
            4,
            true,
            true,
            [0.12, 0.0, -4.0],
            1.0,
            0.0,
            0.0,
            0.0,
        );
        p.payload.voice.fade_samples_u16 = 16;
        inbox[0] = p;
        dsp_process_quantum(1);
        for _ in 0..4 {
            dsp_process_quantum(0);
        }

        // Sweep x smoothly across ITD delays ~0.8 -> ~2.6 samples (crossing both 1.0 and 2.0 boundaries)
        let mut cap_l = Vec::with_capacity(16 * 128);
        for step in 0..16 {
            let x = 0.12 + (step as f32) * 0.04;
            let mut upd = make_play_packet(
                1,
                150,
                AUDIO_BUS_COMBAT,
                4,
                true,
                true,
                [x, 0.0, -4.0],
                1.0,
                0.0,
                0.0,
                0.0,
            );
            upd.opcode = AUDIO_OP_UPDATE_VOICE_SPATIAL;
            // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
            let ib = unsafe { core::slice::from_raw_parts_mut(dsp_inbox_ptr(), 1) };
            ib[0] = upd;
            dsp_process_quantum(1);
            // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
            cap_l.extend_from_slice(unsafe { core::slice::from_raw_parts(dsp_out_l_ptr(), 128) });
        }

        // Check 2nd finite difference (acceleration) stays smooth — a click/hop creates a huge spike!
        // For a 4 kHz sine at 48 kHz (`w = pi/6`), max |y[n+1] - 2y[n] + y[n-1]| <= A * (2*sin(w/2))^2 ≈ 0.27*A.
        let max_amp = cap_l.iter().fold(0.0f32, |m, &s| m.max(s.abs()));
        let mut max_d2 = 0.0f32;
        for i in 1..(cap_l.len() - 1) {
            let d2 = (cap_l[i + 1] - 2.0 * cap_l[i] + cap_l[i - 1]).abs();
            max_d2 = max_d2.max(d2);
        }
        assert!(
            max_amp > 0.05 && max_d2 < max_amp * 0.45,
            "ITD sweep across integer boundaries must be click-free: max_amp={max_amp:.4}, max_d2={max_d2:.4}"
        );

        // Now test decay at delay ≈ 1.001 samples (`delta = 1.001` where old Thiran hit inner-loop subnormals!)
        let mut upd_zero = make_play_packet(
            1,
            150,
            AUDIO_BUS_COMBAT,
            4,
            true,
            true,
            [0.163, 0.0, -4.0], // ~1.001 sample ITD @ 48 kHz
            0.0,
            0.0,
            0.0,
            0.0,
        );
        upd_zero.opcode = AUDIO_OP_UPDATE_VOICE_SPATIAL;
        // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
        let ib = unsafe { core::slice::from_raw_parts_mut(dsp_inbox_ptr(), 1) };
        ib[0] = upd_zero;
        dsp_process_quantum(1);
        for _ in 0..120 {
            dsp_process_quantum(0);
            // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
            let ol = unsafe { core::slice::from_raw_parts(dsp_out_l_ptr(), 128) };
            for &s in ol {
                assert!(
                    s == 0.0 || s.abs() >= f32::MIN_POSITIVE,
                    "Subnormal leaked during delta≈1.001 ITD decay: {s:e}"
                );
            }
        }
    }

    #[cfg(feature = "c-abi")]
    #[test]
    fn sr_invariant_exponential_fader_ramps_smoothly_at_192khz() {
        let _guard = C_ABI_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        dsp_init(192_000.0);

        // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
        let inbox = unsafe { core::slice::from_raw_parts_mut(dsp_inbox_ptr(), 1) };
        inbox[0] = make_bus_gain_packet(AUDIO_BUS_MASTER, 0.0);
        dsp_process_quantum(1);

        // After 1 quantum @ 192 kHz (`0.667 ms`), tau = 10 ms fader MUST still be ~0.935 (not snapped to 0!)
        // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
        unsafe {
            let mg1 = (*DSP_ENGINE.0.get()).mixer.master_gain_curr;
            assert!(
                (0.90..=0.96).contains(&mg1),
                "192 kHz Master fader after 0.667 ms must ramp smoothly (~0.935), got {mg1:.4}"
            );
        }

        // After 14 more quanta (~10.0 ms total = 1*tau), must be near e^-1 ≈ 0.368
        for _ in 0..14 {
            dsp_process_quantum(0);
        }
        // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
        unsafe {
            let mg15 = (*DSP_ENGINE.0.get()).mixer.master_gain_curr;
            assert!(
                (0.32..=0.42).contains(&mg15),
                "192 kHz Master fader after ~10 ms (1 tau) must be ~0.368, got {mg15:.4}"
            );
        }

        // After ~140 ms (210 quanta), must snap cleanly to exact 0.0
        for _ in 0..200 {
            dsp_process_quantum(0);
        }
        // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
        unsafe {
            let mg_end = (*DSP_ENGINE.0.get()).mixer.master_gain_curr;
            assert_eq!(mg_end, 0.0, "192 kHz Master fader must settle to exact 0.0");
        }
    }

    #[cfg(feature = "c-abi")]
    #[test]
    fn stream_refill_mask_supports_32_slots_latches_across_eof_and_clears_on_refill_commit() {
        let _guard = C_ABI_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        dsp_init(48_000.0);
        let off = dsp_user_slab_offset();
        let frames = 128u32; // Short 2.67 ms chunk on slot 19 (> 4, < 32!)
                             // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
        unsafe {
            let dst = core::slice::from_raw_parts_mut(
                dsp_slab_ptr().add(off as usize) as *mut f32,
                frames as usize,
            );
            dst.fill(0.25);
        }
        let slot19 = 19u16;
        let enc = 1 | ((AUDIO_FMT_PCM_F32 as u16) << 4) | (slot19 << 8);
        assert_eq!(
            dsp_commit_asset_direct(155, off, frames, 0, 0, 48_000, enc),
            1
        );

        // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
        let inbox = unsafe { core::slice::from_raw_parts_mut(dsp_inbox_ptr(), 1) };
        inbox[0] = make_play_packet(
            7,
            155,
            AUDIO_BUS_MUSIC,
            4,
            false,
            false,
            [0.0; 3],
            1.0,
            0.0,
            0.0,
            0.0,
        );
        dsp_process_quantum(1);
        // Voice finishes inside quantum 0; run 10 more idle quanta -> bit 19 MUST stay latched!
        for _ in 0..10 {
            dsp_process_quantum(0);
        }
        // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
        let telem = unsafe { &*dsp_telemetry_ptr() };
        assert_ne!(
            telem.load_stream_refill_mask() & (1 << 19),
            0,
            "stream_slot=19 must set and latch stream_refill_mask bit 19 across idle quanta after EOF"
        );
        assert_eq!(
            telem.load_underrun_count(),
            1,
            "stream_slot=19 EOF must increment streaming underrun_count"
        );

        // Refilling (re-committing) slot 19 clears the latched refill bit cleanly!
        assert_eq!(
            dsp_commit_asset_direct(155, off, frames, 0, 0, 48_000, enc),
            1
        );
        dsp_process_quantum(0);
        assert_eq!(
            telem.load_stream_refill_mask() & (1 << 19),
            0,
            "Re-committing stream_slot=19 must clear its latched refill bit"
        );
    }

    #[cfg(feature = "c-abi")]
    #[test]
    fn continuous_hrtf_sweeps_smoothly_across_horizon_and_zenith_without_pole_jump() {
        let listener = crate::spatial::ListenerState::new();
        // Sweep elevation smoothly from rear horizon (-15 deg behind) over zenith (+90 deg) to front horizon!
        let steps = 90;
        let mut prev_t = None;
        let mut max_g_step = 0.0f32;
        let mut max_m1_step = 0.0f32;
        for i in 0..=steps {
            // Angle from rear (pi) through zenith (pi/2) to front (0)
            let phi = core::f32::consts::PI * (1.0 - (i as f32) / (steps as f32));
            let pos = [0.0, 4.0 * phi.sin(), -4.0 * phi.cos()];
            let t = crate::spatial::compute_3d_spatial_targets(
                &listener, pos, 1.0, 0.0, 0.0, 0.0, 48_000.0, None,
            );
            if let Some(pt) = prev_t {
                let p: crate::spatial::ComputedSpatialTargets = pt;
                for ear in 0..2 {
                    for s in 0..3 {
                        max_g_step = max_g_step.max(
                            (t.hrtf_targets[ear].stages[s].g - p.hrtf_targets[ear].stages[s].g)
                                .abs(),
                        );
                        max_m1_step = max_m1_step.max(
                            (t.hrtf_targets[ear].stages[s].m1 - p.hrtf_targets[ear].stages[s].m1)
                                .abs(),
                        );
                    }
                }
            }
            prev_t = Some(t);
        }
        assert!(
            max_g_step < 0.02 && max_m1_step < 0.05,
            "Continuous HRTF sweep across ±20.5 deg & zenith must have zero discrete bin/pole jumps: max_g_step={max_g_step:.4}, max_m1_step={max_m1_step:.4}"
        );

        // Exact zenith [0, 10, 0] must be perfectly L==R symmetric AND match approaching from front or rear!
        let z_front = crate::spatial::compute_3d_spatial_targets(
            &listener,
            [0.0, 10.0, -0.01],
            1.0,
            0.0,
            0.0,
            0.0,
            48_000.0,
            None,
        );
        let z_rear = crate::spatial::compute_3d_spatial_targets(
            &listener,
            [0.0, 10.0, 0.01],
            1.0,
            0.0,
            0.0,
            0.0,
            48_000.0,
            None,
        );
        for s in 0..3 {
            assert!(
                (z_front.hrtf_targets[0].stages[s].m1 - z_rear.hrtf_targets[0].stages[s].m1).abs()
                    < 0.01,
                "Zenith HRIR must be azimuth-neutral from front vs rear (no +3.9 dB snap!)"
            );
            assert!(
                (z_front.hrtf_targets[0].stages[s].m1 - z_front.hrtf_targets[1].stages[s].m1).abs()
                    < 1.0e-5,
                "Zenith HRIR must be L==R symmetric"
            );
        }
    }

    #[cfg(feature = "c-abi")]
    #[test]
    fn hann_pre_decimation_rejects_075_fs_out_and_step10_grating_lobe_aliases() {
        let _guard = C_ABI_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let enc = 1 | ((AUDIO_FMT_PCM_F32 as u16) << 4) | (0xFF << 8);

        let measure_rms = |out_sr: f32, tone_hz: f32, pitch_q4_12: u16| -> f32 {
            dsp_init(out_sr);
            let off = dsp_user_slab_offset();
            let frames = 48_000u32;
            // SAFETY: `off` and `frames` fit inside the initialized static sample slab.
            unsafe {
                let dst = core::slice::from_raw_parts_mut(
                    dsp_slab_ptr().add(off as usize) as *mut f32,
                    frames as usize,
                );
                for (i, s) in dst.iter_mut().enumerate() {
                    *s = 0.5 * (core::f32::consts::TAU * tone_hz * (i as f32 / 48_000.0)).sin();
                }
            }
            assert_eq!(
                dsp_commit_asset_direct(160, off, frames, 0, frames, 48_000, enc),
                1
            );
            // SAFETY: Serialized test holds `C_ABI_TEST_LOCK`; reading 1-slot inbox slice.
            let inbox = unsafe { core::slice::from_raw_parts_mut(dsp_inbox_ptr(), 1) };
            let mut p = make_play_packet(
                1,
                160,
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
            p.payload.voice.fade_samples_u16 = 16;
            p.payload.voice.pitch_q4_12 = pitch_q4_12;
            inbox[0] = p;
            dsp_process_quantum(1);
            for _ in 0..8 {
                dsp_process_quantum(0);
            }
            let mut sum_sq = 0.0f32;
            let mut count = 0usize;
            for _ in 0..8 {
                dsp_process_quantum(0);
                // SAFETY: Serialized test reads initialized 128-sample output buffer.
                let ol = unsafe { core::slice::from_raw_parts(dsp_out_l_ptr(), 128) };
                for &s in ol {
                    sum_sq += s * s;
                    count += 1;
                }
            }
            (sum_sq / (count as f32)).sqrt()
        };

        // 1. At 8 kHz output (`step = 6.0`), `0.75 * fs_out = 6,000 Hz` must be rejected by > 13 dB vs 500 Hz
        let ref_8k = measure_rms(8_000.0, 500.0, AUDIO_PITCH_Q4_12_ONE);
        let alias_075 = measure_rms(8_000.0, 6_000.0, AUDIO_PITCH_Q4_12_ONE);
        let rej_075_db = 20.0 * ((alias_075 + 1e-9) / (ref_8k + 1e-9)).log10();
        assert!(
            rej_075_db < -13.0,
            "Hann decimation must suppress 0.75*fs_out (6 kHz @ 8 kHz) by > 13 dB, got {rej_075_db:.2} dB"
        );

        // 2. At `step = 10.0` (48 kHz asset at 2.5x pitch on 12 kHz output: `fs_out_eff = 4.8 kHz`),
        //    the old 4-tap box had a 0 dB grating lobe at `4 * 4.8 kHz = 19.2 kHz`!
        let ref_step10 = measure_rms(12_000.0, 500.0, 10_240); // 2.5x * (48k/12k) = step 10.0
        let alias_grating = measure_rms(12_000.0, 19_200.0, 10_240);
        let rej_grating_db = 20.0 * ((alias_grating + 1e-9) / (ref_step10 + 1e-9)).log10();
        assert!(
            rej_grating_db < -25.0,
            "Hann K=16 decimation at step=10 must crush old 4*fs_out grating lobe by > 25 dB, got {rej_grating_db:.2} dB"
        );
    }

    #[cfg(feature = "c-abi")]
    #[test]
    fn occluded_3d_eof_drains_svf_tail_cleanly_at_192khz_and_svf_ignores_nan_cutoff() {
        let _guard = C_ABI_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        // 1. SvfLowPassBatch4::set_target_log2_fc must ignore NaN/Inf without poisoning state or dirty flags
        let mut svf = crate::svf::SvfLowPassBatch4::new_open();
        svf.reset_lane(0, 12.0, 1.0 / 48_000.0, 20_400.0);
        svf.set_target_log2_fc(0, f32::NAN);
        svf.set_target_log2_fc(0, f32::INFINITY);
        assert_eq!(svf.log2_fc_target[0], 12.0);
        assert_eq!(svf.coeffs_dirty[0], 0);

        // 2. Heavily occluded 3D impulse at 192 kHz drains SVF tail beyond 512 samples until |ic1|+|ic2| < 1e-4
        dsp_init(192_000.0);
        let off = dsp_user_slab_offset();
        let frames = 256u32;
        // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
        unsafe {
            let dst = core::slice::from_raw_parts_mut(
                dsp_slab_ptr().add(off as usize) as *mut f32,
                frames as usize,
            );
            dst.fill(0.8);
        }
        let enc = 1 | ((AUDIO_FMT_PCM_F32 as u16) << 4) | (0xFF << 8);
        assert_eq!(
            dsp_commit_asset_direct(165, off, frames, 0, 0, 192_000, enc),
            1
        );
        // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
        let inbox = unsafe { core::slice::from_raw_parts_mut(dsp_inbox_ptr(), 1) };
        let mut p = make_play_packet(
            1,
            165,
            AUDIO_BUS_COMBAT,
            5,
            false,
            true,
            [0.0, 0.0, -1.5],
            1.0,
            0.0,
            1.0,
            0.0,
        );
        p.payload.voice.fade_samples_u16 = 16;
        inbox[0] = p;
        dsp_process_quantum(1);
        for _ in 0..20 {
            dsp_process_quantum(0);
        }
        assert_eq!(
            dsp_active_voice_count(),
            0,
            "Occluded 3D voice at 192 kHz must deactivate cleanly within 10 ms max drain"
        );
    }

    #[cfg(not(target_arch = "wasm32"))]
    #[test]
    fn audio_dsp_heap_instance_processes_audio_without_static_globals() {
        let mut dsp = AudioDsp::new(48_000.0);
        assert_eq!(AudioDsp::abi_version(), gerry_abi::DSP_ABI_VERSION);
        let off = dsp.user_slab_offset() as usize;
        let frames = 1024u32;
        // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
        let dst = unsafe {
            core::slice::from_raw_parts_mut(
                dsp.slab_mut().as_mut_ptr().add(off) as *mut f32,
                frames as usize,
            )
        };
        for (i, s) in dst.iter_mut().enumerate() {
            *s = (core::f32::consts::TAU * 440.0 * (i as f32 / 48_000.0)).sin() * 0.5;
        }
        let enc = 1 | ((AUDIO_FMT_PCM_F32 as u16) << 4) | (0xFF << 8);
        assert!(dsp.commit_asset_direct(
            200,
            AudioAssetCommitPayload {
                slab_byte_offset: off as u32,
                sample_frames: frames,
                loop_start_frame: 0,
                loop_end_frame: frames,
                sample_rate_hz: 48_000,
                encoding_and_channels: enc,
                _reserved: 0,
            }
        ));
        let pkts = [
            make_set_param_packet(AUDIO_PARAM_REVERB_RETURN_GAIN, 0, 0.25, 0.0, 0),
            make_play_packet(
                77,
                200,
                AUDIO_BUS_COMBAT,
                3,
                true,
                false,
                [0.0; 3],
                1.0,
                0.0,
                0.0,
                0.0,
            ),
        ];
        dsp.process_quantum(&pkts);
        assert_eq!(dsp.active_voice_count(), 1);
        let rms: f32 = dsp.out_l().iter().map(|x| x * x).sum();
        assert!(rms > 1e-3);

        let mut stop = AudioCommandPacket::nop();
        stop.opcode = AUDIO_OP_STOP_VOICE;
        stop.voice_id = 77;
        dsp.process_quantum(&[stop]);
        for _ in 0..8 {
            dsp.process_quantum(&[]);
        }
        assert_eq!(dsp.active_voice_count(), 0);
        assert_eq!(
            dsp.telemetry()
                .voice_ended_seq
                .load(core::sync::atomic::Ordering::Relaxed),
            1
        );
        assert_eq!(
            dsp.telemetry()
                .last_ended_voice_id
                .load(core::sync::atomic::Ordering::Relaxed),
            77
        );
    }

    #[cfg(feature = "encoder")]
    #[test]
    fn exported_ima_adpcm_encoder_round_trips_block_64() {
        let mut pcm = [0i16; IMA_ADPCM_BLOCK_FRAMES];
        for (i, s) in pcm.iter_mut().enumerate() {
            *s = ((core::f32::consts::TAU * 520.0 * (i as f32 / 48_000.0)).sin() * 14_000.0) as i16;
        }
        let mut blk = [0u8; IMA_ADPCM_BLOCK_BYTES];
        encode_ima_adpcm_block_64(&pcm, &mut blk);
        let hdr = i16::from_le_bytes([blk[0], blk[1]]);
        assert_eq!(hdr, pcm[0]);
    }

    #[cfg(feature = "c-abi")]
    #[test]
    fn dsp_c_abi_slab_profile_matches_features_and_abi_version() {
        let _guard = C_ABI_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        assert_eq!(dsp_abi_version(), gerry_abi::DSP_ABI_VERSION);
        dsp_init(48_000.0);
        #[cfg(feature = "slab-mib-16")]
        assert_eq!(dsp_slab_capacity_bytes(), 16 * 1024 * 1024);
        #[cfg(not(feature = "slab-mib-16"))]
        assert_eq!(dsp_slab_capacity_bytes(), 56 * 1024 * 1024);

        let user_off = dsp_user_slab_offset();
        assert_eq!(user_off % 64, 0);
        #[cfg(feature = "procedural-bank")]
        assert!(user_off > 64_000);
        #[cfg(not(feature = "procedural-bank"))]
        assert_eq!(user_off, 0);
    }

    #[cfg(feature = "c-abi")]
    #[test]
    fn audio_op_set_param_controls_reverb_distance_and_ducking() {
        let _guard = C_ABI_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        dsp_init(48_000.0);
        let enc = 1 | ((AUDIO_FMT_PCM_F32 as u16) << 4) | (0xFF << 8);
        let off = dsp_user_slab_offset();
        let frames = 2048u32;
        // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
        unsafe {
            let dst = core::slice::from_raw_parts_mut(
                dsp_slab_ptr().add(off as usize) as *mut f32,
                frames as usize,
            );
            for (i, s) in dst.iter_mut().enumerate() {
                *s = (core::f32::consts::TAU * 660.0 * (i as f32 / 48_000.0)).sin() * 0.6;
            }
        }
        assert_eq!(
            dsp_commit_asset_direct(210, off, frames, 0, frames, 48_000, enc),
            1
        );

        // 1. Test distance model LINEAR vs INVERSE_CLAMPED via SET_PARAM
        // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
        let inbox = unsafe { core::slice::from_raw_parts_mut(dsp_inbox_ptr(), 5) };
        inbox[0] = make_set_param_packet(AUDIO_PARAM_DIST_REF_M, 0, 1.0, 0.0, 0);
        inbox[1] = make_set_param_packet(AUDIO_PARAM_DIST_MAX_M, 0, 10.0, 0.0, 0);
        inbox[2] = make_set_param_packet(AUDIO_PARAM_DIST_ROLLOFF, 0, 1.0, 0.0, 0);
        inbox[3] = make_set_param_packet(AUDIO_PARAM_DIST_MODEL, 0, 2.0, 0.0, 2); // LINEAR
        inbox[4] = make_play_packet(
            10,
            210,
            AUDIO_BUS_COMBAT,
            3,
            true,
            true,
            [0.0, 0.0, -12.0], // beyond max_m = 10 -> 0 in LINEAR
            1.0,
            0.0,
            0.0,
            0.0,
        );
        dsp_process_quantum(5);
        for _ in 0..8 {
            dsp_process_quantum(0);
        }
        // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
        let rms_linear_far: f32 = unsafe {
            core::slice::from_raw_parts(dsp_out_l_ptr(), AUDIO_QUANTUM_FRAMES)
                .iter()
                .map(|x| x * x)
                .sum()
        };
        assert!(
            rms_linear_far < 1e-6,
            "LINEAR beyond max distance must silence: {rms_linear_far}"
        );

        // Switch distance model to INVERSE (1, unclamped past max_m) at runtime -> source becomes audible
        // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
        let inbox = unsafe { core::slice::from_raw_parts_mut(dsp_inbox_ptr(), 1) };
        inbox[0] = make_set_param_packet(AUDIO_PARAM_DIST_MODEL, 1, 1.0, 0.0, 1);
        dsp_process_quantum(1);
        for _ in 0..16 {
            dsp_process_quantum(0);
        }
        // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
        let rms_inv_far: f32 = unsafe {
            core::slice::from_raw_parts(dsp_out_l_ptr(), AUDIO_QUANTUM_FRAMES)
                .iter()
                .map(|x| x * x)
                .sum()
        };
        assert!(
            rms_inv_far > 1e-4,
            "INVERSE at 12m must stay audible past max_m=10: {rms_inv_far}"
        );

        // 2. Test reverb RT60, damping, pre-delay, return gain & ducking params execute cleanly and visibly shape tail
        dsp_init(48_000.0);
        // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
        unsafe {
            let dst = core::slice::from_raw_parts_mut(
                dsp_slab_ptr().add(off as usize) as *mut f32,
                frames as usize,
            );
            for (i, s) in dst.iter_mut().enumerate() {
                *s = (core::f32::consts::TAU * 660.0 * (i as f32 / 48_000.0)).sin() * 0.6;
            }
        }
        assert_eq!(
            dsp_commit_asset_direct(210, off, frames, 0, frames, 48_000, enc),
            1
        );
        // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
        let inbox = unsafe { core::slice::from_raw_parts_mut(dsp_inbox_ptr(), 10) };
        inbox[0] = make_set_param_packet(AUDIO_PARAM_REVERB_RT60_DC, 0, 2.5, 5.0, 0);
        inbox[1] = make_set_param_packet(AUDIO_PARAM_REVERB_RT60_HF, 0, 1.8, 5.0, 0);
        inbox[2] = make_set_param_packet(AUDIO_PARAM_REVERB_DAMPING, 0, 0.2, 5.0, 0);
        inbox[3] = make_set_param_packet(AUDIO_PARAM_REVERB_RETURN_GAIN, 0, 1.2, 0.0, 0);
        inbox[4] = make_set_param_packet(AUDIO_PARAM_REVERB_PRE_DELAY_MS, 0, 20.0, 0.0, 0);
        inbox[5] = make_set_param_packet(AUDIO_PARAM_DUCK_DEPTH_DB, 0, -12.0, 0.0, 0);
        inbox[6] = make_set_param_packet(AUDIO_PARAM_DUCK_ATTACK_MS, 0, 10.0, 0.0, 0);
        inbox[7] = make_set_param_packet(AUDIO_PARAM_DUCK_RELEASE_MS, 0, 80.0, 0.0, 0);
        inbox[8] = make_set_param_packet(AUDIO_PARAM_DUCK_CARVE_DB, 0, -6.0, 0.0, 0);
        inbox[9] = make_play_packet(
            11,
            210,
            AUDIO_BUS_COMBAT,
            3,
            true,
            false,
            [0.0; 3],
            1.0,
            0.0,
            0.0,
            1.0,
        );
        dsp_process_quantum(10);
        for _ in 0..24 {
            dsp_process_quantum(0);
        }
        // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
        let ol = unsafe { core::slice::from_raw_parts(dsp_out_l_ptr(), AUDIO_QUANTUM_FRAMES) };
        assert!(ol.iter().all(|x| x.is_finite()));
        assert!(ol.iter().map(|x| x * x).sum::<f32>() > 1e-3);
    }

    #[cfg(feature = "c-abi")]
    #[test]
    fn voice_ended_seq_tracks_eof_stop_and_steal() {
        let _guard = C_ABI_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        dsp_init(48_000.0);
        let enc = 1 | ((AUDIO_FMT_PCM_F32 as u16) << 4) | (0xFF << 8);
        let off = dsp_user_slab_offset();
        let short_frames = 128u32;
        let long_frames = 4096u32;
        // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
        unsafe {
            let p_short = core::slice::from_raw_parts_mut(
                dsp_slab_ptr().add(off as usize) as *mut f32,
                short_frames as usize,
            );
            p_short.fill(0.4);
            let p_long = core::slice::from_raw_parts_mut(
                dsp_slab_ptr().add(off as usize + 1024) as *mut f32,
                long_frames as usize,
            );
            p_long.fill(0.3);
        }
        assert_eq!(
            dsp_commit_asset_direct(220, off, short_frames, 0, 0, 48_000, enc),
            1
        );
        assert_eq!(
            dsp_commit_asset_direct(221, off + 1024, long_frames, 0, long_frames, 48_000, enc),
            1
        );

        // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
        let telem = unsafe { &*dsp_telemetry_ptr() };
        assert_eq!(
            telem
                .voice_ended_seq
                .load(core::sync::atomic::Ordering::Relaxed),
            0
        );

        // 1. Natural EOF
        // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
        let inbox = unsafe { core::slice::from_raw_parts_mut(dsp_inbox_ptr(), 1) };
        let mut p1 = make_play_packet(
            101,
            220,
            AUDIO_BUS_COMBAT,
            3,
            false,
            false,
            [0.0; 3],
            1.0,
            0.0,
            0.0,
            0.0,
        );
        p1.payload.voice.fade_samples_u16 = 8;
        inbox[0] = p1;
        dsp_process_quantum(1);
        for _ in 0..8 {
            dsp_process_quantum(0);
        }
        assert_eq!(
            telem
                .voice_ended_seq
                .load(core::sync::atomic::Ordering::Relaxed),
            1
        );
        assert_eq!(
            telem
                .last_ended_voice_id
                .load(core::sync::atomic::Ordering::Relaxed),
            101
        );

        // 2. Explicit STOP_VOICE
        // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
        let inbox = unsafe { core::slice::from_raw_parts_mut(dsp_inbox_ptr(), 1) };
        inbox[0] = make_play_packet(
            202,
            221,
            AUDIO_BUS_COMBAT,
            3,
            true,
            false,
            [0.0; 3],
            1.0,
            0.0,
            0.0,
            0.0,
        );
        dsp_process_quantum(1);
        // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
        let inbox = unsafe { core::slice::from_raw_parts_mut(dsp_inbox_ptr(), 1) };
        let mut stop = AudioCommandPacket::nop();
        stop.opcode = AUDIO_OP_STOP_VOICE;
        stop.voice_id = 202;
        inbox[0] = stop;
        dsp_process_quantum(1);
        for _ in 0..8 {
            dsp_process_quantum(0);
        }
        assert_eq!(
            telem
                .voice_ended_seq
                .load(core::sync::atomic::Ordering::Relaxed),
            2
        );
        assert_eq!(
            telem
                .last_ended_voice_id
                .load(core::sync::atomic::Ordering::Relaxed),
            202
        );

        // 3. Stealing when filling all 64 primary slots + 1 higher-priority incoming voice
        // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
        let inbox = unsafe { core::slice::from_raw_parts_mut(dsp_inbox_ptr(), 64) };
        for (i, slot) in inbox.iter_mut().enumerate() {
            let pri = if i == 0 { 1 } else { 3 };
            *slot = make_play_packet(
                (300 + i) as u16,
                221,
                AUDIO_BUS_COMBAT,
                pri,
                true,
                false,
                [0.0; 3],
                1.0,
                0.0,
                0.0,
                0.0,
            );
        }
        dsp_process_quantum(64);
        assert_eq!(dsp_active_voice_count(), 64);
        let seq_before_steal = telem
            .voice_ended_seq
            .load(core::sync::atomic::Ordering::Relaxed);
        // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
        let inbox = unsafe { core::slice::from_raw_parts_mut(dsp_inbox_ptr(), 1) };
        inbox[0] = make_play_packet(
            500,
            221,
            AUDIO_BUS_COMBAT,
            5,
            true,
            false,
            [0.0; 3],
            1.0,
            0.0,
            0.0,
            0.0,
        );
        dsp_process_quantum(1);
        assert!(
            telem
                .voice_ended_seq
                .load(core::sync::atomic::Ordering::Relaxed)
                > seq_before_steal,
            "Stealing a voice must increment voice_ended_seq"
        );
        let stolen_id = telem
            .last_ended_voice_id
            .load(core::sync::atomic::Ordering::Relaxed);
        assert_eq!(
            stolen_id, 300,
            "Lowest-priority (tier 1) voice 300 should be stolen"
        );
    }

    #[cfg(feature = "c-abi")]
    #[test]
    fn voice_ended_ring_packed_captures_32plus_burst_ends_and_wraps_cleanly() {
        let _guard = C_ABI_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        assert_eq!(dsp_abi_version(), 0x0004_0000);
        dsp_init(48_000.0);
        let enc = 1 | ((AUDIO_FMT_PCM_F32 as u16) << 4) | (0xFF << 8);
        let off = dsp_user_slab_offset();
        let short_frames = 64u32;
        // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
        unsafe {
            let p_short = core::slice::from_raw_parts_mut(
                dsp_slab_ptr().add(off as usize) as *mut f32,
                short_frames as usize,
            );
            p_short.fill(0.25);
        }
        assert_eq!(
            dsp_commit_asset_direct(230, off, short_frames, 0, 0, 48_000, enc),
            1
        );

        // Spawn 40 one-shot 2D 64-frame voices simultaneously -> all 40 naturally end inside quantum 0!
        // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
        let inbox = unsafe { core::slice::from_raw_parts_mut(dsp_inbox_ptr(), 40) };
        for (i, slot) in inbox.iter_mut().enumerate() {
            let mut p = make_play_packet(
                1000 + i as u16,
                230,
                AUDIO_BUS_COMBAT,
                3,
                false,
                false,
                [0.0; 3],
                0.5,
                0.0,
                0.0,
                0.0,
            );
            p.payload.voice.fade_samples_u16 = 16;
            *slot = p;
        }
        dsp_process_quantum(40);
        assert_eq!(dsp_active_voice_count(), 0);

        // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
        let telem = unsafe { &*dsp_telemetry_ptr() };
        let seq = telem
            .voice_ended_seq
            .load(core::sync::atomic::Ordering::Acquire);
        assert_eq!(seq, 40);
        // The 32-entry ring must retain the latest 32 entries (slots 8..40 => voice IDs 1008..1040).
        for s in (seq - 32)..seq {
            let got = telem.load_voice_ended_ring_entry(s as usize);
            assert_eq!(got, 1000 + s as u16, "mismatch at seq {s}");
        }
        assert_eq!(
            telem
                .last_ended_voice_id
                .load(core::sync::atomic::Ordering::Relaxed),
            1039
        );
    }

    #[cfg(feature = "c-abi")]
    #[test]
    fn per_bus_lpf_filters_each_bus_independently_and_bypasses_at_20khz() {
        let _guard = C_ABI_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let enc = 1 | ((AUDIO_FMT_PCM_F32 as u16) << 4) | (0xFF << 8);
        let buses = [
            AUDIO_BUS_DIALOGUE,
            AUDIO_BUS_CRITICAL,
            AUDIO_BUS_COMBAT,
            AUDIO_BUS_MUSIC,
            AUDIO_BUS_AMBIENCE,
        ];

        for &bus_id in &buses {
            let measure_bus_4khz_rms = |lpf_hz: f32, smooth_ms: f32| -> f32 {
                dsp_init(48_000.0);
                let off = dsp_user_slab_offset();
                let frames = 4096u32;
                // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
                unsafe {
                    let dst = core::slice::from_raw_parts_mut(
                        dsp_slab_ptr().add(off as usize) as *mut f32,
                        frames as usize,
                    );
                    for (i, s) in dst.iter_mut().enumerate() {
                        *s = 0.5
                            * crate::math::fast_sin(
                                core::f32::consts::TAU * 4_000.0 * (i as f32 / 48_000.0),
                            );
                    }
                }
                assert_eq!(
                    dsp_commit_asset_direct(240, off, frames, 0, frames, 48_000, enc),
                    1
                );

                // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
                let inbox = unsafe { core::slice::from_raw_parts_mut(dsp_inbox_ptr(), 2) };
                inbox[0] = make_set_param_packet(
                    AUDIO_PARAM_BUS_LPF_HZ_BASE + bus_id as u16,
                    0,
                    lpf_hz,
                    smooth_ms,
                    0,
                );
                inbox[1] = make_play_packet(
                    70, 240, bus_id, 3, true, false, [0.0; 3], 1.0, 0.0, 0.0, 0.0,
                );
                dsp_process_quantum(2);
                for _ in 0..24 {
                    dsp_process_quantum(0);
                }
                let mut sum_sq = 0.0f32;
                let mut count = 0usize;
                for _ in 0..8 {
                    dsp_process_quantum(0);
                    // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
                    let ol = unsafe { core::slice::from_raw_parts(dsp_out_l_ptr(), 128) };
                    for &s in ol {
                        assert!(s.is_finite());
                        assert!(s == 0.0 || s.abs() >= f32::MIN_POSITIVE);
                        sum_sq += s * s;
                        count += 1;
                    }
                }
                (sum_sq / count as f32).sqrt()
            };

            let rms_bypass = measure_bus_4khz_rms(20_000.0, 0.0);
            let rms_muffled = measure_bus_4khz_rms(400.0, 0.0);
            let rms_smoothed = measure_bus_4khz_rms(400.0, 20.0);
            let atten_db = 20.0 * ((rms_muffled + 1.0e-9) / (rms_bypass + 1.0e-9)).log10();
            assert!(
                atten_db < -28.0,
                "Bus {bus_id} LPF at 400 Hz must heavily attenuate 4 kHz tone (< -28 dB), got {atten_db:.2} dB"
            );
            assert!(
                (rms_smoothed - rms_muffled).abs() < 0.02,
                "Smoothed LPF on bus {bus_id} must converge cleanly to 400 Hz target"
            );
        }

        // Verify bypassing on one bus (400 Hz on Music) leaves Combat unattenuated AND reopening >= 20 kHz restores full signal!
        dsp_init(48_000.0);
        let off = dsp_user_slab_offset();
        let frames = 4096u32;
        // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
        unsafe {
            let dst = core::slice::from_raw_parts_mut(
                dsp_slab_ptr().add(off as usize) as *mut f32,
                frames as usize,
            );
            for (i, s) in dst.iter_mut().enumerate() {
                *s = 0.5
                    * crate::math::fast_sin(
                        core::f32::consts::TAU * 4_000.0 * (i as f32 / 48_000.0),
                    );
            }
        }
        assert_eq!(
            dsp_commit_asset_direct(241, off, frames, 0, frames, 48_000, enc),
            1
        );
        // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
        let inbox = unsafe { core::slice::from_raw_parts_mut(dsp_inbox_ptr(), 2) };
        inbox[0] = make_set_param_packet(
            AUDIO_PARAM_BUS_LPF_HZ_BASE + AUDIO_BUS_MUSIC as u16,
            0,
            400.0,
            0.0,
            0,
        );
        inbox[1] = make_play_packet(
            71,
            241,
            AUDIO_BUS_COMBAT,
            3,
            true,
            false,
            [0.0; 3],
            1.0,
            0.0,
            0.0,
            0.0,
        );
        dsp_process_quantum(2);
        for _ in 0..8 {
            dsp_process_quantum(0);
        }
        let combat_rms = {
            // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
            let ol = unsafe { core::slice::from_raw_parts(dsp_out_l_ptr(), 128) };
            (ol.iter().map(|s| s * s).sum::<f32>() / 128.0).sqrt()
        };
        assert!(
            combat_rms > 0.25,
            "LPF on Music bus must not attenuate Combat bus, got rms={combat_rms}"
        );
        // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
        unsafe {
            let eng = &*DSP_ENGINE.0.get();
            assert_eq!(eng.mixer.bus_lpf_cutoff_hz(AUDIO_BUS_MUSIC as usize), 400.0);
            assert_eq!(
                eng.mixer.bus_lpf_cutoff_hz(AUDIO_BUS_COMBAT as usize),
                20_000.0
            );
        }
    }

    #[cfg(feature = "c-abi")]
    #[test]
    fn graceful_stop_across_streaming_eof_triggers_zero_false_underruns() {
        let _guard = C_ABI_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        dsp_init(48_000.0);
        // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
        let telem = unsafe { &*dsp_telemetry_ptr() };

        // Commit a short 256-frame streaming asset (`stream_slot = 1`, 48 kHz mono F32)
        let enc_stream1: u16 = 1 | ((AUDIO_FMT_PCM_F32 as u16) << 4) | (1 << 8);
        let off = dsp_user_slab_offset();
        let frames = 256u32;
        // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
        unsafe {
            let p = core::slice::from_raw_parts_mut(
                dsp_slab_ptr().add(off as usize) as *mut f32,
                frames as usize,
            );
            p.fill(0.2);
        }
        assert_eq!(
            dsp_commit_asset_direct(242, off, frames, 0, 0, 48_000, enc_stream1),
            1
        );

        // 1. Play and immediately issue graceful StopVoice (`fade_samples = 384`, 8 ms) so it hits
        //    chunk EOF while `batch.stopping[li] == true` -> MUST report 0 underruns!
        // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
        let inbox = unsafe { core::slice::from_raw_parts_mut(dsp_inbox_ptr(), 2) };
        inbox[0] = make_play_packet(
            901,
            242,
            AUDIO_BUS_MUSIC,
            2,
            false,
            false,
            [0.0; 3],
            1.0,
            0.0,
            0.0,
            0.0,
        );
        let mut stop_pkt = AudioCommandPacket::nop();
        stop_pkt.opcode = AUDIO_OP_STOP_VOICE;
        stop_pkt.voice_id = 901;
        stop_pkt.payload.voice.fade_samples_u16 = 384;
        inbox[1] = stop_pkt;
        dsp_process_quantum(2);
        for _ in 0..4 {
            dsp_process_quantum(0);
        }
        assert_eq!(
            telem
                .underrun_count
                .load(core::sync::atomic::Ordering::Relaxed),
            0,
            "Graceful StopVoice crossfade reaching chunk EOF must never count as a streaming underrun"
        );

        // 2. Playing a non-stopping streaming chunk to starvation EOF still increments underrun_count
        // SAFETY: Serialized test invocation using initialized static DSP state/buffers.
        let inbox = unsafe { core::slice::from_raw_parts_mut(dsp_inbox_ptr(), 1) };
        inbox[0] = make_play_packet(
            902,
            242,
            AUDIO_BUS_MUSIC,
            2,
            false,
            false,
            [0.0; 3],
            1.0,
            0.0,
            0.0,
            0.0,
        );
        dsp_process_quantum(1);
        for _ in 0..3 {
            dsp_process_quantum(0);
        }
        assert_eq!(
            telem
                .underrun_count
                .load(core::sync::atomic::Ordering::Relaxed),
            1,
            "Unstopped streaming chunk hitting EOF must still report genuine underrun"
        );
    }

    #[cfg(feature = "c-abi")]
    #[test]
    fn abi_v4_caps_layout_hash_and_extended_telemetry() {
        let _guard = C_ABI_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        assert_eq!(dsp_abi_version(), DSP_ABI_VERSION);
        assert_eq!(dsp_abi_layout_hash_lo(), DSP_ABI_LAYOUT_HASH_LO);
        assert_eq!(dsp_abi_layout_hash_hi(), DSP_ABI_LAYOUT_HASH_HI);
        let caps = dsp_query_caps();
        assert_ne!(caps & AUDIO_CAP_FDN_REVERB8, 0);
        assert_ne!(caps & AUDIO_CAP_FDN_SILENCE_FASTPATH, 0);
        assert_ne!(caps & AUDIO_CAP_GAIN_Q2_14, 0);
        assert_ne!(caps & AUDIO_CAP_PITCH_Q4_12, 0);
        assert_ne!(caps & AUDIO_CAP_VOICE_EXT, 0);
        assert_ne!(caps & AUDIO_CAP_TELEMETRY_V4, 0);
        assert_ne!(caps & AUDIO_CAP_ABI_LAYOUT_HASH, 0);

        let mut ring = AudioSpscRingBuffer::zeroed();
        ring.init_v4(48_000);
        assert_eq!(
            dsp_validate_spsc_header(
                ring.producer.magic,
                ring.producer.capacity_mask,
                ring.producer.dsp_abi_version,
                ring.producer.layout_hash_lo,
                ring.producer.layout_hash_hi,
            ),
            1
        );
        assert_eq!(
            dsp_validate_spsc_header(
                AUDIO_SPSC_MAGIC,
                AUDIO_SPSC_MASK,
                0x0003_0000,
                DSP_ABI_LAYOUT_HASH_LO,
                DSP_ABI_LAYOUT_HASH_HI,
            ),
            0
        );

        dsp_init(48_000.0);
        let enc = 1 | ((AUDIO_FMT_PCM_F32 as u16) << 4) | (0xFF << 8);
        let off = dsp_user_slab_offset();
        let frames = 48_000u32;
        // SAFETY: Serialized test writes deterministic loud mono test wave within slab bounds.
        unsafe {
            let dst = core::slice::from_raw_parts_mut(
                dsp_slab_ptr().add(off as usize) as *mut f32,
                frames as usize,
            );
            for (i, s) in dst.iter_mut().enumerate() {
                *s = 0.85 * (core::f32::consts::TAU * 440.0 * (i as f32 / 48_000.0)).sin();
            }
        }
        assert_eq!(
            dsp_commit_asset_direct(243, off, frames, 0, frames, 48_000, enc),
            1
        );

        // Spawn 65 low/high priority voices -> trigger 1 priority steal, plus +9 dB gain driving limiter GR!
        // SAFETY: Serialized test holds `C_ABI_TEST_LOCK`; mutating 65 inbox packets (< 256 cap).
        let inbox = unsafe { core::slice::from_raw_parts_mut(dsp_inbox_ptr(), 65) };
        for (i, slot) in inbox.iter_mut().enumerate() {
            *slot = make_play_packet(
                (i + 1) as u16,
                243,
                AUDIO_BUS_COMBAT,
                if i == 0 { 1 } else { 4 },
                true,
                false,
                [0.0; 3],
                2.8,
                0.0,
                0.0,
                0.25,
            );
        }
        dsp_process_quantum(65);
        for _ in 0..4 {
            dsp_process_quantum(0);
        }
        dsp_report_overrun(2);

        // Inject an unknown opcode to verify `dsp_dropped_packets` telemetry
        // SAFETY: Serialized test holds `C_ABI_TEST_LOCK`; mutating 1 inbox packet.
        let inbox_unk = unsafe { core::slice::from_raw_parts_mut(dsp_inbox_ptr(), 1) };
        let mut bad = AudioCommandPacket::nop();
        bad.opcode = 250;
        inbox_unk[0] = bad;
        dsp_process_quantum(1);

        // SAFETY: Serialized test reads static telemetry struct after quantum execution.
        let telem = unsafe { &*dsp_telemetry_ptr() };
        assert_eq!(telem.load_stolen_voices_count(), 1);
        assert_eq!(telem.load_overrun_count(), 2);
        assert_eq!(telem.load_dsp_dropped_packets(), 1);
        assert!(
            telem.load_limiter_gr_q16() > 0,
            "Overdriven +9 dB mix must report non-zero limiter gain reduction in Q16.16 dB"
        );
        assert_eq!(telem.load_reverb_active_flag(), 1);
    }

    #[cfg(feature = "c-abi")]
    #[test]
    fn voice_ext_doppler_cone_start_offset_and_reverb_preset_work() {
        let _guard = C_ABI_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        dsp_init(48_000.0);
        let enc = 1 | ((AUDIO_FMT_PCM_F32 as u16) << 4) | (0xFF << 8);
        let off = dsp_user_slab_offset();
        let frames = 4_800u32;
        // First half silent, second half 1.0 pulse so start_offset seeks cleanly into active region!
        // SAFETY: Serialized test writes within committed slab allocation.
        unsafe {
            let dst = core::slice::from_raw_parts_mut(
                dsp_slab_ptr().add(off as usize) as *mut f32,
                frames as usize,
            );
            dst[..2_400].fill(0.0);
            for (i, s) in dst[2_400..].iter_mut().enumerate() {
                *s = 0.5 * (core::f32::consts::TAU * 600.0 * (i as f32 / 48_000.0)).sin();
            }
        }
        assert_eq!(
            dsp_commit_asset_direct(244, off, frames, 0, frames, 48_000, enc),
            1
        );

        let mut p = make_play_packet(
            77,
            244,
            AUDIO_BUS_COMBAT,
            4,
            true,
            true,
            [0.0, 0.0, -5.0],
            1.0,
            0.0,
            0.0,
            0.0,
        );
        p.payload.voice.pitch_q4_12 = pack_pitch_q4_12(1.0);
        let mut ext = AudioCommandPacket::nop();
        ext.opcode = AUDIO_OP_SET_VOICE_EXT;
        ext.voice_id = 77;
        ext.payload = AudioCommandPayload {
            voice_ext: AudioVoiceExtPayload {
                start_offset_frames: 2_450,
                ext_flags: AUDIO_VOICE_EXT_FLAG_START_OFFSET
                    | AUDIO_VOICE_EXT_FLAG_DOPPLER
                    | AUDIO_VOICE_EXT_FLAG_CONE
                    | AUDIO_VOICE_EXT_FLAG_REVERB_PRESET,
                reverb_preset: AUDIO_REVERB_PRESET_LARGE_CATHEDRAL,
                cone_outer_gain_unorm8: 25,
                vel_cm_s: [0, 0, 3_433], // Moving +34.33 m/s (toward listener at origin -> ~1.11x Doppler)
                cone_inner_cos_snorm16: 29_000,
                cone_dir_snorm16: [0, 0, 32_767], // Pointed at listener (+Z from -5)
                cone_outer_cos_snorm16: 16_384,
            },
        };
        // SAFETY: Serialized test holds `C_ABI_TEST_LOCK`; writes 2 inbox packets.
        let inbox = unsafe { core::slice::from_raw_parts_mut(dsp_inbox_ptr(), 2) };
        inbox[0] = p;
        inbox[1] = ext;
        dsp_process_quantum(2);
        for _ in 0..3 {
            dsp_process_quantum(0);
        }
        // SAFETY: Serialized test reads static DSP output slice.
        let ol = unsafe { core::slice::from_raw_parts(dsp_out_l_ptr(), 128) };
        let rms = (ol.iter().map(|s| s * s).sum::<f32>() / 128.0).sqrt();
        assert!(
            rms > 0.01,
            "Start offset seek into active tail must emit non-silent audio immediately, got rms={rms}"
        );
        // SAFETY: Serialized test reads static DSP engine state for verified Doppler & cathedral preset.
        unsafe {
            let eng = &*c_abi::DSP_ENGINE.0.get();
            assert!((eng.reverb.rt60_dc_s() - 3.60).abs() < 0.02);
            let slot = (eng.voice_id_to_slot[77] - 1) as usize;
            assert!(eng.batches[slot >> 2].step_ratio[slot & 3] > 1.05);
        }
    }

    #[test]
    fn fdn_reverb_silence_fast_path_and_clean_wakeup() {
        let mut rev = HouseholderFdnReverb8::zeroed();
        rev.init(48_000.0);
        assert!(
            !rev.is_active(),
            "Newly initialized FDN reverb starts cleanly in idle silence fast-path"
        );

        let silent = [0.0f32; AUDIO_QUANTUM_FRAMES];
        let mut wet_l = [1.0f32; AUDIO_QUANTUM_FRAMES];
        let mut wet_r = [1.0f32; AUDIO_QUANTUM_FRAMES];
        rev.process_quantum_128(&silent, &mut wet_l, &mut wet_r);
        assert!(!rev.is_active());
        assert!(wet_l.iter().all(|&s| s == 0.0));
        assert!(wet_r.iter().all(|&s| s == 0.0));

        // Inject an impulse -> wakes reverb cleanly without NaN/DC
        let mut impulse = [0.0f32; AUDIO_QUANTUM_FRAMES];
        impulse[0] = 0.8;
        impulse[1] = -0.8;
        rev.process_quantum_128(&impulse, &mut wet_l, &mut wet_r);
        assert!(rev.is_active());
        assert!(wet_l.iter().chain(wet_r.iter()).all(|&s| s.is_finite()));

        // Shorten RT60 and let tail decay below -96 dBFS so silence fast-path re-engages cleanly
        rev.set_rt60_dc(0.10, 0.0);
        rev.set_rt60_hf(0.05, 0.0);
        for _ in 0..300 {
            rev.process_quantum_128(&silent, &mut wet_l, &mut wet_r);
        }
        assert!(
            !rev.is_active(),
            "FDN reverb must re-enter silence bypass after decay tail exhausts below -96 dBFS"
        );

        // Next non-silent burst wakes immediately with zero click/DC spike
        rev.process_quantum_128(&impulse, &mut wet_l, &mut wet_r);
        assert!(rev.is_active());
        assert!(wet_l.iter().all(|&s| s.is_finite() && s.abs() < 2.0));
    }
}
