//! `#![no_std]` `#![forbid(unsafe_code)]` Core Optimization Subsystem (`crates/gerry-polish`).
//!
//! Zero external dependencies, zero `alloc`/`Vec`/`Box`/`HashMap`, zero `#[target_feature]`,
//! zero panics/unwraps, and fixed `<= 128 KiB` footprint (`PolishWorld`).
//!
//! Subsystems:
//! - [`pool`]: Generational `NonZeroU32` [`PolishHandle`] + `HandlePool`, [`DoubleBufferedArena`],
//!   and [`BatchedMeshGuard`] math.
//! - [`warmup`]: Staged 64-job/16-phase [`BootWarmupDag`] + 5-stage [`PipelineCompileMonitor`].
//! - [`lod`]: Meshoptimizer/RTR4 Eq. 19.6 SSE [`classify_entity_lod`], 20% hysteresis,
//!   16-frame staggered phase-stride [`SseLodState`], non-colliding 256-bucket mapping, and
//!   32-bit draw sort keys.
//! - [`streaming`]: `2Q-SIEVE!` + `DT-SIEVE` unified GPU VRAM [`ResidencyPlanner2QSieve`] with
//!   watermark hysteresis (`90% -> 78%`) and `3`-frame deferred retirement.
//! - [`governor`]: Rolling 256-frame `P50/P95/P99/max` [`FrameTelemetryRing`] and presentation-only
//!   [`AdaptiveQualityGovernor`] with CPU-bound protection and asymmetric hysteresis.

#![no_std]
#![forbid(unsafe_code)]

#[cfg(test)]
extern crate std;

pub mod governor;
pub mod lod;
pub mod pool;
pub mod streaming;
pub mod warmup;

pub use governor::{
    AdaptiveQualityGovernor, BoundClassification, FrameTelemetryRing, FrameTimingSample,
    GovernorConfig, GovernorMode, TelemetryStats, TELEMETRY_WINDOW_FRAMES,
};
pub use lod::{
    classify_entity_lod, classify_entity_lod_sq, effective_lod_bucket, pack_draw_sort_key,
    BucketLodSpec, CullPolicy, SseLodState, DEFAULT_HYSTERESIS_RATIO, DEFAULT_SUBPIXEL_MIN_PX,
    LOD_PACKED_BYTES, LOD_TIER_0, LOD_TIER_1, LOD_TIER_2, LOD_TIER_CULLED, MAX_BASE_BUCKETS,
    MAX_LOD_ENTITIES,
};
pub use pool::{BatchedMeshGuard, DoubleBufferedArena, HandlePool, PolishHandle};
pub use streaming::{
    ResidencyCommand, ResidencyOp, ResidencyPlanner2QSieve, ResidencySlot, TouchOutcome,
    DEFAULT_MIN_RESIDENCY_FRAMES, DEFAULT_RETIRE_DELAY_FRAMES, RESIDENCY_FLAG_CHUNK_LOD,
    RESIDENCY_FLAG_GLB_MESH, RESIDENCY_FLAG_KTX2_TEX, RESIDENCY_FLAG_PINNED,
};
pub use warmup::{
    BootJob, BootPhase, BootPhaseSpec, BootWarmupDag, CompileStage, PipelineCompileMonitor,
    RendererBackendKind, MAX_WARMUP_JOBS, MAX_WARMUP_PHASES,
};

/// Plain `core`-only telemetry & governor readout produced by [`PolishWorld::summary`],
/// suitable for zero-copy copying into `gerry_abi::PolishSnapshot` in Stage 2 integration.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct PolishSummary {
    pub enabled: bool,
    pub deterministic_lock: bool,
    pub lock_cull: bool,
    pub curtain_dropped: bool,
    pub boot_phase: BootPhase,
    pub boot_progress_bps: u32,
    pub compile_counts: [u32; 5],
    pub telemetry: TelemetryStats,
    pub render_scale_q8: u16,
    pub lod_bias_q8: u16,
    pub vfx_budget_q8: u16,
    pub governor_tier: u8,
    pub bound_classification: BoundClassification,
    pub vram_used_kib: u32,
    pub vram_budget_kib: u32,
    pub residency_evictions: u32,
    pub residency_in_flight: u32,
    pub subpixel_culled_count: u32,
    pub lod_transitions_frame: u32,
    pub pending_cmd_count: u32,
    pub post_rebuild_miss_count: u32,
    pub bucket_lod_tier: [u8; MAX_BASE_BUCKETS],
}

/// Unified pure-Rust optimization state (`<= 128 KiB`, target `~65–85 KiB`) combining warmup DAG,
/// compile monitor, 256-bucket SSE LOD state, `2Q-SIEVE!` streaming planner, telemetry ring,
/// and adaptive quality governor.
pub struct PolishWorld {
    pub boot_dag: BootWarmupDag,
    pub compile_monitor: PipelineCompileMonitor,
    pub lod_state: SseLodState,
    pub bucket_specs: [BucketLodSpec; MAX_BASE_BUCKETS],
    pub cull_policy: CullPolicy,
    pub residency: ResidencyPlanner2QSieve<1024>,
    pub telemetry: FrameTelemetryRing,
    pub governor: AdaptiveQualityGovernor,
    pub bucket_lod_tier: [u8; MAX_BASE_BUCKETS],
    pub enabled: bool,
    pub frame_index: u32,
    pub subpixel_culled_count: u32,
    pub lod_transitions_frame: u32,
    pub viewport_height_px: f32,
    pub tan_half_fov_y: f32,
}

const _: () = assert!(core::mem::size_of::<PolishWorld>() <= 131_072);

impl PolishWorld {
    /// Creates an initialized [`PolishWorld`] configured for `backend`, `target_frame_us`, and
    /// `vram_budget_bytes`.
    pub fn new(
        backend: RendererBackendKind,
        target_frame_us: u32,
        vram_budget_bytes: u64,
        is_mobile: bool,
    ) -> Self {
        let target = if target_frame_us > 0 {
            target_frame_us
        } else {
            FrameTelemetryRing::DEFAULT_TARGET_US
        };
        Self {
            boot_dag: BootWarmupDag::new(backend),
            compile_monitor: PipelineCompileMonitor::new(),
            lod_state: SseLodState::new(),
            bucket_specs: [BucketLodSpec::INHERIT_BOUNDS; MAX_BASE_BUCKETS],
            cull_policy: CullPolicy::new(),
            residency: ResidencyPlanner2QSieve::new(vram_budget_bytes, is_mobile),
            telemetry: FrameTelemetryRing::new(target),
            governor: AdaptiveQualityGovernor::new(GovernorConfig::new(
                GovernorMode::AutoMobileOnly,
                is_mobile,
                target,
            )),
            bucket_lod_tier: [0; MAX_BASE_BUCKETS],
            enabled: true,
            frame_index: 0,
            subpixel_culled_count: 0,
            lod_transitions_frame: 0,
            viewport_height_px: 1080.0,
            tan_half_fov_y: 0.577_350_26, // tan(30 deg) for 60 deg vFOV
        }
    }

    /// Re-initializes all subsystems in-place without stack copy overhead.
    pub fn reset(
        &mut self,
        backend: RendererBackendKind,
        target_frame_us: u32,
        vram_budget_bytes: u64,
        is_mobile: bool,
    ) {
        let target = if target_frame_us > 0 {
            target_frame_us
        } else {
            FrameTelemetryRing::DEFAULT_TARGET_US
        };
        self.boot_dag.reset(backend);
        self.compile_monitor.reset();
        self.lod_state.reset();
        self.bucket_specs.fill(BucketLodSpec::DEFAULT);
        self.cull_policy = CullPolicy::new();
        self.residency.reset(vram_budget_bytes, is_mobile);
        self.telemetry.reset(target);
        self.governor.configure(GovernorConfig::new(
            GovernorMode::AutoMobileOnly,
            is_mobile,
            target,
        ));
        self.bucket_lod_tier.fill(0);
        self.enabled = true;
        self.frame_index = 0;
        self.subpixel_culled_count = 0;
        self.lod_transitions_frame = 0;
        self.viewport_height_px = 1080.0;
        self.tan_half_fov_y = 0.577_350_26;
    }

    /// Updates projection dimensions used by per-entity SSE LOD classification.
    #[inline]
    pub fn set_projection(&mut self, viewport_height_px: f32, tan_half_fov_y: f32) {
        if viewport_height_px.is_finite() && viewport_height_px > 1.0 {
            self.viewport_height_px = viewport_height_px;
        }
        if tan_half_fov_y.is_finite() && tan_half_fov_y > 1.0e-5 {
            self.tan_half_fov_y = tan_half_fov_y;
        }
    }

    /// Installs or updates the [`BucketLodSpec`] for `base_bucket`.
    #[inline]
    pub fn set_bucket_spec(&mut self, base_bucket: u8, spec: BucketLodSpec) {
        if let Some(dst) = self.bucket_specs.get_mut(base_bucket as usize) {
            *dst = spec;
        }
    }

    /// Begins a simulation/render frame: updates camera-cut LOD trigger and resets per-frame counters.
    pub fn begin_frame(&mut self, cam_pos: [f32; 3]) {
        self.frame_index = self.frame_index.wrapping_add(1);
        self.subpixel_culled_count = 0;
        self.lod_transitions_frame = 0;
        self.bucket_lod_tier.fill(255);
        if !self.cull_policy.lock_cull {
            self.lod_state.begin_frame(cam_pos);
        }
    }

    /// Finishes the frame's LOD evaluation countdown.
    #[inline]
    pub fn end_frame(&mut self) {
        self.lod_state.end_frame();
    }

    /// Classifies an entity's SSE LOD tier (`0..=2`, or `3` culled) using `self.bucket_specs` and
    /// `self.governor.lod_bias_f32()`, updating per-frame counters and `bucket_lod_tier`.
    pub fn classify_entity(
        &mut self,
        entity_id: usize,
        base_bucket: u8,
        dist_cam: f32,
        instance_scale: f32,
    ) -> u8 {
        if !self.enabled || !self.cull_policy.per_entity_lod_enabled {
            return LOD_TIER_0;
        }
        let spec = self
            .bucket_specs
            .get(base_bucket as usize)
            .copied()
            .unwrap_or(BucketLodSpec::DEFAULT);
        let eff_height =
            self.viewport_height_px * ((self.governor.render_scale_q8() as f32) / 256.0);
        let lod_bias = self.governor.lod_bias_f32();

        let (tier, transitioned) = self.lod_state.evaluate_entity(
            self.frame_index,
            entity_id,
            &spec,
            dist_cam,
            instance_scale,
            eff_height,
            self.tan_half_fov_y,
            lod_bias,
        );

        if tier == LOD_TIER_CULLED {
            if self.cull_policy.subpixel_cull_enabled {
                self.subpixel_culled_count = self.subpixel_culled_count.saturating_add(1);
                return LOD_TIER_CULLED;
            }
            return LOD_TIER_2;
        }

        if transitioned {
            self.lod_transitions_frame = self.lod_transitions_frame.saturating_add(1);
        }
        let eff_b = effective_lod_bucket(base_bucket, tier, MAX_BASE_BUCKETS);
        if let Some(slot) = self.bucket_lod_tier.get_mut(eff_b as usize) {
            *slot = tier;
        }
        tier
    }

    /// Evaluates one visible entity using squared camera distance `dist_sq` (zero `.sqrt()`)
    /// and hot AoSoA `SpatialBoundsChunk4` radius fallback when `BucketLodSpec::bound_radius == 0.0`.
    pub fn classify_entity_sq(
        &mut self,
        entity_id: usize,
        base_bucket: u8,
        dist_sq: f32,
        hot_bound_radius: f32,
    ) -> u8 {
        if !self.enabled || !self.cull_policy.per_entity_lod_enabled {
            return LOD_TIER_0;
        }
        let spec = self
            .bucket_specs
            .get(base_bucket as usize)
            .copied()
            .unwrap_or(BucketLodSpec::INHERIT_BOUNDS);
        let eff_height =
            self.viewport_height_px * ((self.governor.render_scale_q8() as f32) / 256.0);
        let lod_bias = self.governor.lod_bias_f32();

        let (tier, transitioned) = self.lod_state.evaluate_entity_sq(
            self.frame_index,
            entity_id,
            &spec,
            dist_sq,
            hot_bound_radius,
            eff_height,
            self.tan_half_fov_y,
            lod_bias,
        );

        if tier == LOD_TIER_CULLED {
            if self.cull_policy.subpixel_cull_enabled {
                self.subpixel_culled_count = self.subpixel_culled_count.saturating_add(1);
                return LOD_TIER_CULLED;
            }
            return LOD_TIER_2;
        }

        if transitioned {
            self.lod_transitions_frame = self.lod_transitions_frame.saturating_add(1);
        }
        let eff_b = effective_lod_bucket(base_bucket, tier, MAX_BASE_BUCKETS);
        if let Some(slot) = self.bucket_lod_tier.get_mut(eff_b as usize) {
            *slot = tier;
        }
        tier
    }

    /// Marks the loading curtain dropped so subsequent draw-time pipeline misses are flagged.
    #[inline]
    pub fn mark_curtain_dropped(&mut self) {
        self.compile_monitor.mark_curtain_dropped();
        self.telemetry.reset_hitches();
    }

    /// Records frame timings and steps the adaptive quality governor.
    pub fn record_frame_timing(&mut self, frame_us: u32, sim_us: u32, gpu_us: u32) -> bool {
        let count_hitch = self.compile_monitor.is_curtain_dropped();
        let stats = self.telemetry.record(frame_us, sim_us, gpu_us, count_hitch);
        self.governor.step(&stats)
    }

    /// Records full frame timings (`frame_us`, `sim_us`, `encode_us`, `gpu_us`) and steps the governor.
    pub fn record_frame_timing_detailed(
        &mut self,
        frame_us: u32,
        sim_us: u32,
        encode_us: u32,
        gpu_us: u32,
    ) -> bool {
        let count_hitch = self.compile_monitor.is_curtain_dropped();
        let stats =
            self.telemetry
                .record_detailed(frame_us, sim_us, encode_us, gpu_us, count_hitch);
        self.governor.step(&stats)
    }

    /// Produces a compact ABI-ready summary of all [`PolishWorld`] metrics and governor outputs.
    pub fn summary(&self) -> PolishSummary {
        PolishSummary {
            enabled: self.enabled,
            deterministic_lock: self.governor.deterministic_lock(),
            lock_cull: self.cull_policy.lock_cull,
            curtain_dropped: self.compile_monitor.is_curtain_dropped(),
            boot_phase: self.boot_dag.boot_phase(),
            boot_progress_bps: self.boot_dag.boot_progress_bps(),
            compile_counts: self.compile_monitor.counts(),
            telemetry: self.telemetry.stats(),
            render_scale_q8: self.governor.render_scale_q8(),
            lod_bias_q8: self.governor.lod_bias_q8(),
            vfx_budget_q8: self.governor.vfx_budget_q8(),
            governor_tier: self.governor.governor_tier(),
            bound_classification: self.governor.bound_classification(),
            vram_used_kib: (self.residency.vram_used_bytes() / 1024).min(u32::MAX as u64) as u32,
            vram_budget_kib: (self.residency.vram_budget_bytes() / 1024).min(u32::MAX as u64)
                as u32,
            residency_evictions: self.residency.total_evictions(),
            residency_in_flight: self.residency.in_flight_uploads(),
            subpixel_culled_count: self.subpixel_culled_count,
            lod_transitions_frame: self.lod_transitions_frame,
            pending_cmd_count: self.residency.pending_cmd_count() as u32,
            post_rebuild_miss_count: self.compile_monitor.post_curtain_draw_misses(),
            bucket_lod_tier: self.bucket_lod_tier,
        }
    }
}

impl Default for PolishWorld {
    fn default() -> Self {
        Self::new(
            RendererBackendKind::WebGpu,
            FrameTelemetryRing::DEFAULT_TARGET_US,
            256 * 1024 * 1024,
            false,
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::boxed::Box;

    #[test]
    fn polish_world_size_within_128_kib_budget() {
        let sz = core::mem::size_of::<PolishWorld>();
        assert!(sz <= 131_072, "PolishWorld size {sz} exceeds 128 KiB");
        assert!(
            sz <= 90_000,
            "PolishWorld size {sz} drifted above ~65-85 KiB target"
        );
    }

    #[test]
    fn polish_world_end_to_end_smoke() {
        let mut world = Box::new(PolishWorld::new(
            RendererBackendKind::WebGpu,
            16_667,
            64 * 1024 * 1024,
            false,
        ));

        world
            .boot_dag
            .advance_milestone(BootPhase::Bootstrap, 1_500);
        let j = world
            .boot_dag
            .add_job(1, 0, 0, 2_000, 10_000, 0, 1)
            .unwrap();
        let mut slots = [0u8; 4];
        assert_eq!(world.boot_dag.next_ready_batch(&mut slots), 1);
        assert!(world.boot_dag.complete_job(j, 1_800));
        assert!(world.boot_dag.is_ready());

        world.mark_curtain_dropped();
        world.begin_frame([0.0, 0.0, 0.0]);
        let tier = world.classify_entity(0, 2, 10.0, 1.0);
        assert_eq!(tier, LOD_TIER_0);
        world.end_frame();

        world.record_frame_timing(12_000, 2_000, 9_000);
        let sum = world.summary();
        assert_eq!(sum.boot_phase, BootPhase::Ready);
        assert_eq!(sum.boot_progress_bps, 10_000);
        assert_eq!(
            sum.bucket_lod_tier[effective_lod_bucket(2, LOD_TIER_0, 256) as usize],
            0
        );
        assert_eq!(sum.render_scale_q8, 256);
    }
}
