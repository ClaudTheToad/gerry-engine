//! Unified Rust Facade Crate for **Gerry Engine** (`v0.6.6`, `MIT`).
//!
//! `gerry-engine` re-exports the core Gerry Engine Rust crates behind one dependency with
//! unified feature flags and zero `#[no_mangle]` or `#[panic_handler]` collisions:
//!
//! - `abi` (`gerry-abi`): `#![no_std]` cross-layer binary ABI contracts (`InputFrameState`,
//!   `RenderFrameHeader`, `AudioCommandPacket`, `WorldConfig`, `GcolHeader`, `AiInfo`, `NavInfo`,
//!   `PhysicsQueryBuffer`).
//! - `sim` (`gerry-sim`): AoSoA 50k-entity world, tiered `rapier3d`/`rapier2d` & `parry` physics,
//!   flow-field navigation, scalable AI director, VAT animation, and 5-ray acoustic occlusion.
//! - `audio` (`gerry-audio-dsp`): `#![no_std]` 3D spatial & psychoacoustic audio DSP (`AudioDsp`,
//!   Woodworth ITD + MagLS HRTF, Cytomic SVF occlusion, 8-line Householder FDN reverb, BS.1770-4
//!   lookahead limiter). Linked with `gerry-audio-dsp`'s `c-abi` feature disabled so `gerry-sim`
//!   and `gerry-audio-dsp` compose cleanly in one crate graph on both native and `wasm32`.
//!
//! # Feature Flags
//!
//! - `default`: `["abi", "sim", "audio", "dim3"]`
//! - `abi`: Enables the `abi` module (`gerry_abi`).
//! - `sim`: Enables the `sim` module (`gerry_sim`; requires `dim3` or `dim2`).
//! - `audio`: Enables the `audio` module (`gerry_audio_dsp` with `procedural-bank`, without `c-abi`).
//! - `dim3`: Enables 3D physics/BVH (`rapier3d`/`parry3d`) when `sim` is active.
//! - `dim2`: Enables 2D physics/BVH (`rapier2d`/`parry2d`) when `sim` is active.
//! - `vertical-slice`: Enables the built-in `"THE VAULT DOOR"` vertical slice (`sim` + `dim3`).
//! - `deterministic`: Enables `glam/libm`, `glam/scalar-math`, and Rapier/Parry
//!   `enhanced-determinism` when `sim` is active.
//! - `relaxed-simd`: Enables presentation-only FMA culling kernels in `gerry_sim`.
//! - `audio-procedural-bank`: Enables the built-in 8-asset procedural SFX/VO/Music bank.
//! - `audio-slab-mib-16`: Shrinks the audio sample slab from `56 MiB` to `16 MiB`.
//! - `audio-encoder`: Exposes IMA-ADPCM 4:1 block encoding helpers (`encode_ima_adpcm_block_64`).

#![cfg_attr(
    all(
        not(feature = "sim"),
        any(target_arch = "wasm32", not(feature = "audio")),
        not(test)
    ),
    no_std
)]

#[cfg(all(feature = "sim", not(any(feature = "dim3", feature = "dim2"))))]
compile_error!(
    "When the `sim` feature is enabled on `gerry-engine`, enable either `dim3` (default) or `dim2`."
);

/// Crate version string from Cargo package metadata.
pub const VERSION: &str = env!("CARGO_PKG_VERSION");

/// Crate SPDX license identifier from Cargo package metadata (`MIT`).
pub const LICENSE: &str = env!("CARGO_PKG_LICENSE");

/// Canonical crate package name (`gerry-engine`).
pub const CRATE_NAME: &str = env!("CARGO_PKG_NAME");

/// Compile-time snapshot of active `gerry-engine` Cargo feature flags.
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub struct EngineFeatureFlags {
    pub abi: bool,
    pub sim: bool,
    pub audio: bool,
    pub dim3: bool,
    pub dim2: bool,
    pub vertical_slice: bool,
    pub deterministic: bool,
    pub relaxed_simd: bool,
    pub audio_procedural_bank: bool,
    pub audio_slab_mib_16: bool,
    pub audio_encoder: bool,
}

impl EngineFeatureFlags {
    /// Returns the compile-time active feature flag set for this build.
    #[inline]
    pub const fn current() -> Self {
        Self {
            abi: cfg!(feature = "abi"),
            sim: cfg!(feature = "sim"),
            audio: cfg!(feature = "audio"),
            dim3: cfg!(feature = "dim3"),
            dim2: cfg!(feature = "dim2"),
            vertical_slice: cfg!(feature = "vertical-slice"),
            deterministic: cfg!(feature = "deterministic"),
            relaxed_simd: cfg!(feature = "relaxed-simd"),
            audio_procedural_bank: cfg!(feature = "audio-procedural-bank"),
            audio_slab_mib_16: cfg!(feature = "audio-slab-mib-16"),
            audio_encoder: cfg!(feature = "audio-encoder"),
        }
    }
}

/// Returns the compile-time active [`EngineFeatureFlags`] for this build.
#[inline]
pub const fn active_features() -> EngineFeatureFlags {
    EngineFeatureFlags::current()
}

/// Cross-layer `#![no_std]` binary ABI contracts (`gerry-abi`).
#[cfg(feature = "abi")]
pub use gerry_abi as abi;

/// AoSoA simulation, tiered Rapier/Parry physics, navigation, AI, animation & acoustics (`gerry-sim`).
#[cfg(feature = "sim")]
pub use gerry_sim as sim;

/// `#![no_std]` 3D spatial & psychoacoustic audio DSP (`gerry-audio-dsp`, compiled without `c-abi`).
#[cfg(feature = "audio")]
pub use gerry_audio_dsp as audio;

/// `#![no_std]` pure-Rust optimization subsystem (`gerry-polish`).
pub use gerry_polish as polish;

/// Unified optimization world state (`gerry_polish::PolishWorld`) re-exported when `sim` is active.
#[cfg(feature = "sim")]
pub use gerry_polish::PolishWorld;

/// Safe, heap-owned 3D spatial audio DSP engine (`gerry_audio_dsp::AudioDsp`) for native hosts.
#[cfg(all(feature = "audio", not(target_arch = "wasm32")))]
pub use gerry_audio_dsp::AudioDsp;

/// Ergonomic common imports across enabled `gerry-engine` subsystems.
pub mod prelude {
    pub use crate::{active_features, EngineFeatureFlags, CRATE_NAME, LICENSE, VERSION};

    #[cfg(feature = "abi")]
    pub use gerry_abi::{
        AiBudgetConfig, AiFlightRecord, AiInfo, AiStats, AudioAssetCommitPayload,
        AudioCommandPacket, AudioTelemetryLine, CohortArchetype, DebugDrawBuffer, DynamicShapeSpec,
        GameCommand, GameCommandBuffer, GameEvent, GameEventBuffer, GameUiStateBuffer,
        InputFrameState, NavInfo, NavStats, PhysicsQueryBuffer, PhysicsQueryHit,
        PhysicsQueryRequest, PolishBucketLodSpec, PolishCmdRingBuffer, PolishCmdRingHeader,
        PolishCullPolicyPayload, PolishGovernorCfgPayload, PolishResidencyCmd, PolishSnapshot,
        RenderAnimHeader, RenderBucketDescriptor, RenderFrameHeader, RenderHeroTable,
        RenderInstanceRecord, SceneInfo, SimFeatureTableEntry, SliceStateHeader,
        StaticBoxColliderDesc, WorldBuildTables, WorldConfig, AI_ABI_VERSION, DSP_ABI_VERSION,
        FEATURE_POLISH, GAME_NONE_ENTITY, GAME_WORLD_MODE_EMPTY, GAME_WORLD_MODE_HORDE,
        GAME_WORLD_MODE_SLICE, GAME_WORLD_MODE_STRESS, GERRY_ABI_VERSION, POLISH_ABI_VERSION,
        SLICE_STATE_MAGIC, WORLD_FLAG_POLISH_ENABLED,
    };

    #[cfg(feature = "sim")]
    pub use gerry_polish::PolishWorld;

    #[cfg(feature = "sim")]
    pub use gerry_sim::acoustics::AcousticScheduler;
    #[cfg(feature = "sim")]
    pub use gerry_sim::ai::AiWorld;
    #[cfg(feature = "sim")]
    pub use gerry_sim::anim::AnimWorld;
    #[cfg(feature = "sim")]
    pub use gerry_sim::aosoa::{AoSoAWorld, WORLD_MAX_ENTITIES};
    #[cfg(feature = "sim")]
    pub use gerry_sim::arena::FrameBumpArena;
    #[cfg(feature = "sim")]
    pub use gerry_sim::entities::EntityRegistry;
    #[cfg(feature = "sim")]
    pub use gerry_sim::hierarchy::TransformHierarchy;
    #[cfg(feature = "sim")]
    pub use gerry_sim::nav::{FlowQuery, NavWorld};
    #[cfg(feature = "sim")]
    pub use gerry_sim::physics::{build_static_scene_boxes, DefaultPhysicsBackend, PhysicsBackend};
    #[cfg(all(feature = "sim", feature = "vertical-slice"))]
    pub use gerry_sim::slice::SliceWorld;
    #[cfg(feature = "sim")]
    pub use gerry_sim::static_scene::StaticScene;
    #[cfg(feature = "sim")]
    pub use gerry_sim::world_sim::{
        ApiRuntimeBuffers, CameraProjection, PlayerCameraState, WorldSimulation, FIXED_DT_F32,
        FIXED_DT_F64,
    };

    #[cfg(all(feature = "audio", feature = "audio-procedural-bank"))]
    pub use gerry_audio_dsp::assets::{
        ASSET_AMB_DECORRELATED_WIND, ASSET_MUSIC_COMBAT_STEM, ASSET_SFX_CRITICAL_PING,
        ASSET_SFX_EXPLOSION, ASSET_SFX_FOOTSTEP_CONCRETE, ASSET_SFX_RICOCHET_IMPACT,
        ASSET_SFX_RIFLE_SHOT, ASSET_VO_SYNTH_DIALOGUE,
    };
    #[cfg(feature = "audio")]
    pub use gerry_audio_dsp::assets::{DSP_SLAB_CAPACITY_BYTES, MAX_AUDIO_ASSETS};
    #[cfg(all(feature = "audio", not(target_arch = "wasm32")))]
    pub use gerry_audio_dsp::AudioDsp;
    #[cfg(all(feature = "audio", feature = "audio-encoder"))]
    pub use gerry_audio_dsp::{
        encode_ima_adpcm_block_64, IMA_ADPCM_BLOCK_BYTES, IMA_ADPCM_BLOCK_FRAMES,
    };
    #[cfg(feature = "audio")]
    pub use gerry_audio_dsp::{AUDIO_QUANTUM_FRAMES, DSP_WASM_MEMORY_PAGES};
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn metadata_and_feature_flags_match_compile_time_cfg() {
        assert_eq!(CRATE_NAME, "gerry-engine");
        assert!(
            VERSION.split('.').count() >= 3,
            "Expected semver version string, got {VERSION}"
        );
        assert_eq!(LICENSE, "MIT");

        let flags = active_features();
        assert_eq!(flags.abi, cfg!(feature = "abi"));
        assert_eq!(flags.sim, cfg!(feature = "sim"));
        assert_eq!(flags.audio, cfg!(feature = "audio"));
        assert_eq!(flags.dim3, cfg!(feature = "dim3"));
        assert_eq!(flags.dim2, cfg!(feature = "dim2"));
        assert_eq!(flags.vertical_slice, cfg!(feature = "vertical-slice"));
        assert_eq!(flags.deterministic, cfg!(feature = "deterministic"));
        assert_eq!(flags.relaxed_simd, cfg!(feature = "relaxed-simd"));
        assert_eq!(
            flags.audio_procedural_bank,
            cfg!(feature = "audio-procedural-bank")
        );
        assert_eq!(flags.audio_slab_mib_16, cfg!(feature = "audio-slab-mib-16"));
        assert_eq!(flags.audio_encoder, cfg!(feature = "audio-encoder"));
    }

    #[cfg(feature = "abi")]
    #[test]
    fn abi_contracts_expose_expected_versions_and_layouts() {
        use core::mem::{align_of, size_of};
        assert_eq!(abi::GERRY_ABI_VERSION, 0x0004_0000);
        assert_eq!(abi::DSP_ABI_VERSION, 0x0004_0000);
        assert_eq!(abi::AI_ABI_VERSION, 0x0001_0000);
        assert_eq!(size_of::<abi::InputFrameState>(), 64);
        assert_eq!(align_of::<abi::InputFrameState>(), 64);
        assert_eq!(size_of::<abi::RenderFrameHeader>(), 128);
        assert_eq!(size_of::<abi::RenderInstanceRecord>(), 32);
        assert_eq!(size_of::<abi::AudioCommandPacket>(), 32);
        assert_eq!(size_of::<abi::WorldConfig>(), 256);
        assert_eq!(size_of::<abi::PhysicsQueryBuffer>(), 49_216);
        assert_eq!(size_of::<prelude::PolishSnapshot>(), 512);
        assert_eq!(align_of::<prelude::PolishSnapshot>(), 64);
        assert_eq!(size_of::<prelude::PolishCmdRingBuffer>(), 2_064);
        assert_eq!(prelude::FEATURE_POLISH, 12);
        assert_eq!(prelude::POLISH_ABI_VERSION, 0x0001_0000);
    }

    #[cfg(feature = "sim")]
    #[test]
    fn polish_world_reexported_under_sim_feature() {
        assert!(core::mem::size_of::<prelude::PolishWorld>() <= 131_072);
        let pw = polish::PolishWorld::default();
        assert_eq!(pw.summary().render_scale_q8, 256);
    }

    #[cfg(all(feature = "abi", feature = "audio", not(target_arch = "wasm32")))]
    #[test]
    fn audio_dsp_renders_bounded_quantum_without_c_abi_symbols() {
        let mut dsp = prelude::AudioDsp::new(48_000.0);
        assert_eq!(prelude::AudioDsp::abi_version(), abi::DSP_ABI_VERSION);
        #[cfg(feature = "audio-slab-mib-16")]
        assert_eq!(dsp.slab_capacity_bytes(), 16 * 1024 * 1024);
        #[cfg(not(feature = "audio-slab-mib-16"))]
        assert_eq!(dsp.slab_capacity_bytes(), 56 * 1024 * 1024);

        #[cfg(feature = "audio-procedural-bank")]
        {
            let pkt = abi::AudioCommandPacket {
                opcode: abi::AUDIO_OP_PLAY_VOICE,
                bus_and_flags: abi::pack_bus_and_flags(abi::AUDIO_BUS_COMBAT, 4, false, true),
                voice_id: 1,
                asset_or_tick: prelude::ASSET_SFX_RIFLE_SHOT,
                payload: abi::AudioCommandPayload {
                    voice: abi::AudioVoiceSpatialPayload {
                        pos_xyz: [2.5, 0.0, -3.0],
                        gain_q2_14: abi::pack_gain_q2_14(0.92),
                        pitch_q4_12: abi::AUDIO_PITCH_Q4_12_ONE,
                        obstruction_unorm16: 0,
                        occlusion_unorm16: 0,
                        reverb_send_unorm16: 8_192,
                        fade_samples_u16: 16,
                    },
                },
            };
            dsp.process_quantum(&[pkt]);
            assert_eq!(dsp.active_voice_count(), 1);
            let peak = dsp
                .out_l()
                .iter()
                .chain(dsp.out_r().iter())
                .fold(0.0f32, |acc, &s| {
                    assert!(s.is_finite(), "Audio DSP emitted non-finite sample");
                    acc.max(s.abs())
                });
            assert!(peak > 0.0 && peak <= 1.0, "Unexpected peak: {peak}");
        }

        #[cfg(not(feature = "audio-procedural-bank"))]
        {
            dsp.process_quantum(&[]);
            assert_eq!(dsp.active_voice_count(), 0);
        }
    }

    #[cfg(all(feature = "audio", feature = "audio-encoder"))]
    #[test]
    fn audio_encoder_compresses_64_sample_block() {
        let mut pcm = [0i16; prelude::IMA_ADPCM_BLOCK_FRAMES];
        for (i, sample) in pcm.iter_mut().enumerate() {
            *sample = ((i as f32 * 0.25).sin() * 12_000.0) as i16;
        }
        let mut out = [0u8; prelude::IMA_ADPCM_BLOCK_BYTES];
        prelude::encode_ima_adpcm_block_64(&pcm, &mut out);
        assert_eq!(i16::from_le_bytes([out[0], out[1]]), pcm[0]);
    }
}
