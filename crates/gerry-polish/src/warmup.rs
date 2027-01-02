//! `#![no_std]` `#![forbid(unsafe_code)]` Staged Boot Warmup DAG & 5-Stage Pipeline Compile Monitor (`warmup.rs`).
//!
//! Drives deterministic frame-budgeted shader/pipeline precompilation with backend-aware
//! watchdogs (`WebGPU` `8s`, `WebGL2` `12s`, `Software` `2.5s`) and zero-allocation EWMA
//! batch sizing.

/// Coarse boot progression phases (`0..=6`, aligned with `POLISH_BOOT_PHASE_*`).
#[repr(u8)]
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum BootPhase {
    Idle = 0,
    Bootstrap = 1,
    WasmDevice = 2,
    SceneDecode = 3,
    PreInstantiate = 4,
    PipelineWarmup = 5,
    Ready = 6,
}

impl BootPhase {
    /// Converts a raw integer phase (`0..=6`) to [`BootPhase`].
    #[inline]
    pub const fn from_u32(v: u32) -> Option<Self> {
        match v {
            0 => Some(Self::Idle),
            1 => Some(Self::Bootstrap),
            2 => Some(Self::WasmDevice),
            3 => Some(Self::SceneDecode),
            4 => Some(Self::PreInstantiate),
            5 => Some(Self::PipelineWarmup),
            6 => Some(Self::Ready),
            _ => None,
        }
    }

    /// Returns the numeric phase discriminant (`0..=6`).
    #[inline]
    pub const fn as_u32(self) -> u32 {
        self as u32
    }
}

/// Active rendering backend profile governing warmup watchdog limits.
#[repr(u8)]
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum RendererBackendKind {
    WebGpu = 0,
    WebGl2 = 1,
    Software = 2,
}

impl RendererBackendKind {
    /// Hard warmup watchdog timeout for WebGPU (`8,000,000 us` = `8 s`).
    pub const WATCHDOG_WEBGPU_US: u32 = 8_000_000;
    /// Hard warmup watchdog timeout for WebGL2 (`12,000,000 us` = `12 s`).
    pub const WATCHDOG_WEBGL2_US: u32 = 12_000_000;
    /// Hard warmup watchdog timeout for software rasterizers like SwiftShader (`2,500,000 us` = `2.5 s`).
    pub const WATCHDOG_SOFTWARE_US: u32 = 2_500_000;

    /// Returns the watchdog timeout in microseconds for this backend.
    #[inline]
    pub const fn watchdog_limit_us(self) -> u32 {
        match self {
            Self::WebGpu => Self::WATCHDOG_WEBGPU_US,
            Self::WebGl2 => Self::WATCHDOG_WEBGL2_US,
            Self::Software => Self::WATCHDOG_SOFTWARE_US,
        }
    }
}

/// Maximum number of warmup jobs tracked in [`BootWarmupDag`].
pub const MAX_WARMUP_JOBS: usize = 64;
/// Maximum number of fine-grained warmup phases tracked in [`BootWarmupDag`].
pub const MAX_WARMUP_PHASES: usize = 16;

const JOB_STATE_PENDING: u8 = 0;
const JOB_STATE_RUNNING: u8 = 1;
const JOB_STATE_DONE: u8 = 2;
const JOB_STATE_SKIPPED_WATCHDOG: u8 = 3;

/// Fixed 24-byte warmup DAG job descriptor.
#[repr(C)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct BootJob {
    /// Bitmask of prerequisite job slot indices (`0..64`).
    pub deps_mask: u64,
    /// Caller-supplied job identifier (e.g. material/pipeline/mesh hash).
    pub job_id: u32,
    /// Estimated execution cost in microseconds.
    pub est_us: u32,
    /// Relative progress weight in basis points (`0..=10_000`).
    pub weight_bps: u16,
    /// Fine-grained phase index (`0..16`).
    pub phase: u8,
    /// Lifecycle state (`0=Pending, 1=Running, 2=Done, 3=SkippedWatchdog`).
    pub state: u8,
    /// Caller-defined job kind tag.
    pub kind: u8,
    /// Scheduling priority (`255` = highest).
    pub priority: u8,
    _pad: [u8; 2],
}

const _: () = assert!(core::mem::size_of::<BootJob>() == 24);

impl BootJob {
    const EMPTY: Self = Self {
        deps_mask: 0,
        job_id: 0,
        est_us: 0,
        weight_bps: 0,
        phase: 0,
        state: JOB_STATE_PENDING,
        kind: 0,
        priority: 0,
        _pad: [0; 2],
    };
}

/// Fixed 16-byte phase descriptor within [`BootWarmupDag`].
#[repr(C)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct BootPhaseSpec {
    /// Bitmask of prerequisite phases (`0..16`).
    pub deps_phase_mask: u16,
    /// Progress floor (`0..=10_000`) when this phase begins.
    pub start_bps: u16,
    /// Progress ceiling (`0..=10_000`) when all jobs in this phase complete.
    pub end_bps: u16,
    /// Number of registered jobs belonging to this phase.
    pub total_jobs: u16,
    /// Number of completed jobs in this phase.
    pub done_jobs: u16,
    /// Coarse [`BootPhase`] mapped to this phase (`0..=6`).
    pub boot_stage: u8,
    /// `1` if configured/active, `0` otherwise.
    pub active: u8,
    /// Accumulated execution time in microseconds.
    pub elapsed_us: u32,
}

const _: () = assert!(core::mem::size_of::<BootPhaseSpec>() == 16);

impl BootPhaseSpec {
    const EMPTY: Self = Self {
        deps_phase_mask: 0,
        start_bps: 0,
        end_bps: 0,
        total_jobs: 0,
        done_jobs: 0,
        boot_stage: 0,
        active: 0,
        elapsed_us: 0,
    };
}

/// Fixed-memory 64-job, 16-phase warmup DAG with EWMA batch budgeting and backend watchdogs.
pub struct BootWarmupDag {
    jobs: [BootJob; MAX_WARMUP_JOBS],
    phases: [BootPhaseSpec; MAX_WARMUP_PHASES],
    completed_mask: u64,
    in_flight_mask: u64,
    registered_mask: u64,
    elapsed_warmup_us: u64,
    ewma_job_us: u32,
    watchdog_limit_us: u32,
    frame_budget_us: u32,
    peak_progress_bps: u32,
    job_count: u16,
    completed_phases_mask: u16,
    boot_phase: BootPhase,
    backend: RendererBackendKind,
    watchdog_tripped: bool,
    ewma_initialized: bool,
}

impl BootWarmupDag {
    /// Default per-frame warmup slice budget (`8,000 us` = `8.0 ms`) keeping UI responsive at 60+ fps.
    pub const DEFAULT_FRAME_BUDGET_US: u32 = 8_000;
    /// Default initial job cost estimate before the first EWMA sample arrives (`1,500 us`).
    pub const DEFAULT_INITIAL_EWMA_US: u32 = 1_500;

    /// Constructs a new [`BootWarmupDag`] targeting `backend`.
    #[inline]
    pub const fn new(backend: RendererBackendKind) -> Self {
        Self {
            jobs: [BootJob::EMPTY; MAX_WARMUP_JOBS],
            phases: [BootPhaseSpec::EMPTY; MAX_WARMUP_PHASES],
            completed_mask: 0,
            in_flight_mask: 0,
            registered_mask: 0,
            elapsed_warmup_us: 0,
            ewma_job_us: Self::DEFAULT_INITIAL_EWMA_US,
            watchdog_limit_us: backend.watchdog_limit_us(),
            frame_budget_us: Self::DEFAULT_FRAME_BUDGET_US,
            peak_progress_bps: 0,
            job_count: 0,
            completed_phases_mask: 0,
            boot_phase: BootPhase::Idle,
            backend,
            watchdog_tripped: false,
            ewma_initialized: false,
        }
    }

    /// Resets the DAG state for a fresh boot cycle on `backend`.
    pub fn reset(&mut self, backend: RendererBackendKind) {
        *self = Self::new(backend);
    }

    /// Updates the backend profile and its corresponding watchdog ceiling.
    #[inline]
    pub fn set_backend(&mut self, backend: RendererBackendKind) {
        self.backend = backend;
        self.watchdog_limit_us = backend.watchdog_limit_us();
    }

    /// Sets the per-frame warmup time budget in microseconds (clamped `>= 250 us`).
    #[inline]
    pub fn set_frame_budget_us(&mut self, budget_us: u32) {
        self.frame_budget_us = budget_us.max(250);
    }

    /// Configures one of the 16 fine-grained warmup phases (`0..16`).
    pub fn configure_phase(
        &mut self,
        phase_idx: u8,
        boot_stage: BootPhase,
        deps_phase_mask: u16,
        start_bps: u16,
        end_bps: u16,
    ) -> bool {
        let idx = phase_idx as usize;
        let Some(p) = self.phases.get_mut(idx) else {
            return false;
        };
        let clamped_start = start_bps.min(10_000);
        let clamped_end = end_bps.clamp(clamped_start, 10_000);
        let self_bit = 1u16 << idx;
        p.deps_phase_mask = deps_phase_mask & !self_bit;
        p.start_bps = clamped_start;
        p.end_bps = clamped_end;
        p.boot_stage = boot_stage as u8;
        p.active = 1;
        true
    }

    /// Adds a warmup job node (`0..64`), returning its assigned slot index or `None` if full/invalid.
    #[allow(clippy::too_many_arguments)]
    pub fn add_job(
        &mut self,
        job_id: u32,
        phase_idx: u8,
        deps_mask: u64,
        est_us: u32,
        weight_bps: u16,
        kind: u8,
        priority: u8,
    ) -> Option<u8> {
        let slot = self.job_count as usize;
        if slot >= MAX_WARMUP_JOBS || (phase_idx as usize) >= MAX_WARMUP_PHASES {
            return None;
        }
        let self_bit = 1u64 << slot;
        let phase_spec = self.phases.get_mut(phase_idx as usize)?;
        phase_spec.active = 1;
        phase_spec.total_jobs = phase_spec.total_jobs.saturating_add(1);
        let stage_bit = 1u16 << phase_idx;
        self.completed_phases_mask &= !stage_bit;

        let job = self.jobs.get_mut(slot)?;
        *job = BootJob {
            deps_mask: deps_mask & !self_bit,
            job_id,
            est_us,
            weight_bps: weight_bps.min(10_000),
            phase: phase_idx,
            state: JOB_STATE_PENDING,
            kind,
            priority,
            _pad: [0; 2],
        };

        self.registered_mask |= self_bit;
        self.job_count = (slot + 1) as u16;
        if self.boot_phase == BootPhase::Idle {
            self.boot_phase = BootPhase::Bootstrap;
        }
        Some(slot as u8)
    }

    /// Returns a read-only view of job metadata at `slot`.
    #[inline]
    pub fn job(&self, slot: u8) -> Option<&BootJob> {
        if (slot as usize) >= (self.job_count as usize) {
            return None;
        }
        self.jobs.get(slot as usize)
    }

    /// Advances elapsed wall-clock warmup time (`delta_us`) and trips the watchdog if exceeded.
    pub fn tick_elapsed(&mut self, delta_us: u32) {
        self.elapsed_warmup_us = self.elapsed_warmup_us.saturating_add(delta_us as u64);
        self.check_watchdog();
    }

    /// Allows host milestones (e.g. `Bootstrap`, `WasmDevice`) to advance coarse phase & bps
    /// monotonically before or alongside DAG jobs.
    pub fn advance_milestone(&mut self, phase: BootPhase, progress_bps: u32) {
        if phase > self.boot_phase {
            self.boot_phase = phase;
        }
        let clamped = progress_bps.min(10_000);
        if clamped > self.peak_progress_bps {
            self.peak_progress_bps = clamped;
        }
        if self.boot_phase == BootPhase::Ready {
            self.peak_progress_bps = 10_000;
        }
    }

    /// Computes recommended job count for the next frame given current EWMA duration and budget.
    pub fn recommended_batch_size(&self) -> usize {
        if self.watchdog_tripped || self.boot_phase == BootPhase::Ready {
            return 0;
        }
        let ready_count = self.count_ready_jobs();
        if ready_count == 0 {
            return 0;
        }
        let per_job = self.ewma_job_us.max(250);
        let budget_count = (self.frame_budget_us / per_job).max(1) as usize;
        budget_count.min(ready_count)
    }

    /// Selects up to `out_slots.len()` dependency-satisfied pending jobs that fit within
    /// `frame_budget_us` (always admitting at least 1 ready job when non-empty to prevent starvation).
    ///
    /// Returns the number of slots written to `out_slots` and marks those jobs as running.
    pub fn next_ready_batch(&mut self, out_slots: &mut [u8]) -> usize {
        if out_slots.is_empty() || self.check_watchdog() || self.boot_phase == BootPhase::Ready {
            return 0;
        }

        let count = self.job_count as usize;
        let mut selected: usize = 0;
        let mut accumulated_us: u32 = 0;

        while selected < out_slots.len() {
            let mut best_slot: Option<usize> = None;
            let mut best_phase: u8 = u8::MAX;
            let mut best_priority: u8 = 0;

            for idx in 0..count {
                let Some(job) = self.jobs.get(idx) else {
                    break;
                };
                if !self.is_job_ready(idx, job) {
                    continue;
                }
                let better = match best_slot {
                    None => true,
                    Some(_) => {
                        job.phase < best_phase
                            || (job.phase == best_phase && job.priority > best_priority)
                    }
                };
                if better {
                    best_slot = Some(idx);
                    best_phase = job.phase;
                    best_priority = job.priority;
                }
            }

            let Some(chosen) = best_slot else {
                break;
            };

            let est = self
                .jobs
                .get(chosen)
                .map(|j| {
                    if j.est_us > 0 {
                        j.est_us
                    } else {
                        self.ewma_job_us
                    }
                })
                .unwrap_or(self.ewma_job_us)
                .max(100);

            if selected > 0 && accumulated_us.saturating_add(est) > self.frame_budget_us {
                break;
            }

            if let Some(job) = self.jobs.get_mut(chosen) {
                job.state = JOB_STATE_RUNNING;
                if let Some(coarse) = BootPhase::from_u32(
                    self.phases
                        .get(job.phase as usize)
                        .map(|p| p.boot_stage as u32)
                        .unwrap_or(BootPhase::PipelineWarmup as u32),
                ) {
                    if coarse > self.boot_phase && coarse < BootPhase::Ready {
                        self.boot_phase = coarse;
                    }
                }
            }
            self.in_flight_mask |= 1u64 << chosen;
            if let Some(dst) = out_slots.get_mut(selected) {
                *dst = chosen as u8;
            }
            accumulated_us = accumulated_us.saturating_add(est);
            selected += 1;
        }

        selected
    }

    /// Marks job `slot` completed with `actual_us` runtime, updating EWMA, phase state, and bps.
    pub fn complete_job(&mut self, slot: u8, actual_us: u32) -> bool {
        let idx = slot as usize;
        if idx >= (self.job_count as usize) {
            return false;
        }
        let phase_idx = {
            let Some(job) = self.jobs.get_mut(idx) else {
                return false;
            };
            if job.state == JOB_STATE_DONE || job.state == JOB_STATE_SKIPPED_WATCHDOG {
                return false;
            }
            job.state = JOB_STATE_DONE;
            job.phase as usize
        };

        let bit = 1u64 << idx;
        self.completed_mask |= bit;
        self.in_flight_mask &= !bit;

        let clamped_sample = actual_us.max(1);
        if !self.ewma_initialized {
            self.ewma_job_us = clamped_sample;
            self.ewma_initialized = true;
        } else {
            // Smooth EWMA alpha = 0.25 -> (3 * prev + sample) / 4
            let smoothed = ((self.ewma_job_us as u64) * 3 + (clamped_sample as u64)) / 4;
            self.ewma_job_us = (smoothed.min(u32::MAX as u64) as u32).max(1);
        }

        self.elapsed_warmup_us = self.elapsed_warmup_us.saturating_add(actual_us as u64);

        if let Some(p) = self.phases.get_mut(phase_idx) {
            p.done_jobs = p.done_jobs.saturating_add(1);
            p.elapsed_us = p.elapsed_us.saturating_add(actual_us);
            if p.done_jobs >= p.total_jobs {
                self.completed_phases_mask |= 1u16 << phase_idx;
            }
        }

        self.recompute_progress();
        self.check_watchdog();
        true
    }

    /// Returns the current coarse boot phase (`0..=6`).
    #[inline]
    pub const fn boot_phase(&self) -> BootPhase {
        self.boot_phase
    }

    /// Returns monotonic boot progress in basis points (`0..=10_000`).
    #[inline]
    pub const fn boot_progress_bps(&self) -> u32 {
        self.peak_progress_bps
    }

    /// Returns the current EWMA per-job duration estimate in microseconds.
    #[inline]
    pub const fn ewma_job_us(&self) -> u32 {
        self.ewma_job_us
    }

    /// Returns accumulated warmup time in microseconds.
    #[inline]
    pub const fn elapsed_warmup_us(&self) -> u64 {
        self.elapsed_warmup_us
    }

    /// Returns the active watchdog timeout ceiling in microseconds.
    #[inline]
    pub const fn watchdog_limit_us(&self) -> u32 {
        self.watchdog_limit_us
    }

    /// Returns `true` when boot reached `Ready` (either naturally or via watchdog skip).
    #[inline]
    pub const fn is_ready(&self) -> bool {
        matches!(self.boot_phase, BootPhase::Ready)
    }

    /// Returns `true` if the backend warmup watchdog limit elapsed and skipped remaining jobs.
    #[inline]
    pub const fn is_watchdog_tripped(&self) -> bool {
        self.watchdog_tripped
    }

    /// Returns bitmask of completed job slots.
    #[inline]
    pub const fn completed_mask(&self) -> u64 {
        self.completed_mask
    }

    fn is_job_ready(&self, idx: usize, job: &BootJob) -> bool {
        if job.state != JOB_STATE_PENDING {
            return false;
        }
        let bit = 1u64 << idx;
        if (self.in_flight_mask & bit) != 0 {
            return false;
        }
        if (job.deps_mask & !self.completed_mask) != 0 {
            return false;
        }
        if let Some(p) = self.phases.get(job.phase as usize) {
            if (p.deps_phase_mask & !self.completed_phases_mask) != 0 {
                return false;
            }
        }
        true
    }

    fn count_ready_jobs(&self) -> usize {
        let count = self.job_count as usize;
        let mut ready = 0usize;
        for idx in 0..count {
            if let Some(job) = self.jobs.get(idx) {
                if self.is_job_ready(idx, job) {
                    ready += 1;
                }
            }
        }
        ready
    }

    fn check_watchdog(&mut self) -> bool {
        if self.watchdog_tripped {
            return true;
        }
        if self.elapsed_warmup_us >= self.watchdog_limit_us as u64 {
            self.watchdog_tripped = true;
            let count = self.job_count as usize;
            for idx in 0..count {
                if let Some(job) = self.jobs.get_mut(idx) {
                    if job.state == JOB_STATE_PENDING || job.state == JOB_STATE_RUNNING {
                        job.state = JOB_STATE_SKIPPED_WATCHDOG;
                    }
                }
            }
            self.in_flight_mask = 0;
            self.boot_phase = BootPhase::Ready;
            self.peak_progress_bps = 10_000;
            return true;
        }
        false
    }

    fn recompute_progress(&mut self) {
        if self.registered_mask != 0
            && (self.completed_mask & self.registered_mask) == self.registered_mask
        {
            self.boot_phase = BootPhase::Ready;
            self.peak_progress_bps = 10_000;
            return;
        }

        let mut total_weight: u64 = 0;
        let mut done_weight: u64 = 0;
        let mut highest_stage: u8 = self.boot_phase as u8;
        let count = self.job_count as usize;

        for idx in 0..count {
            let Some(job) = self.jobs.get(idx) else {
                break;
            };
            let w = (job.weight_bps.max(1)) as u64;
            total_weight = total_weight.saturating_add(w);
            if job.state == JOB_STATE_DONE {
                done_weight = done_weight.saturating_add(w);
                if let Some(p) = self.phases.get(job.phase as usize) {
                    if p.boot_stage > highest_stage && p.boot_stage < BootPhase::Ready as u8 {
                        highest_stage = p.boot_stage;
                    }
                }
            }
        }

        if let Some(bp) = BootPhase::from_u32(highest_stage as u32) {
            if bp > self.boot_phase && bp < BootPhase::Ready {
                self.boot_phase = bp;
            }
        }

        if let Some(raw_bps) = done_weight.saturating_mul(10_000).checked_div(total_weight) {
            let weighted_bps = raw_bps.min(9_999) as u32;
            if weighted_bps > self.peak_progress_bps {
                self.peak_progress_bps = weighted_bps;
            }
        }

        // Also respect configured phase `[start_bps..=end_bps]` ranges if higher.
        for p in &self.phases {
            if p.active != 0 && p.total_jobs > 0 {
                let span = (p.end_bps.saturating_sub(p.start_bps)) as u32;
                let done = (p.done_jobs.min(p.total_jobs)) as u32;
                let total = p.total_jobs as u32;
                let phase_bps = (p.start_bps as u32) + (span.saturating_mul(done) / total);
                let capped = phase_bps.min(9_999);
                if capped > self.peak_progress_bps && done > 0 {
                    self.peak_progress_bps = capped;
                }
            }
        }
    }
}

impl Default for BootWarmupDag {
    #[inline]
    fn default() -> Self {
        Self::new(RendererBackendKind::WebGpu)
    }
}

/// Five pipeline compilation monitoring categories (`POLISH_COMPILE_STAGE_*`).
#[repr(u8)]
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum CompileStage {
    Canvas2d = 0,
    MeshLoad = 1,
    SurfaceAdd = 2,
    RuntimeDrawMiss = 3,
    AsyncSpec = 4,
}

impl CompileStage {
    /// Converts a raw ABI stage integer (`0..=4`) into [`CompileStage`].
    #[inline]
    pub const fn from_u32(v: u32) -> Option<Self> {
        match v {
            0 => Some(Self::Canvas2d),
            1 => Some(Self::MeshLoad),
            2 => Some(Self::SurfaceAdd),
            3 => Some(Self::RuntimeDrawMiss),
            4 => Some(Self::AsyncSpec),
            _ => None,
        }
    }
}

/// 5-stage pipeline compile telemetry monitor with post-curtain runtime draw-miss gating.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct PipelineCompileMonitor {
    counts: [u32; 5],
    curtain_dropped: bool,
    post_curtain_draw_misses: u32,
}

impl PipelineCompileMonitor {
    /// Creates a zeroed monitor with `curtain_dropped = false`.
    #[inline]
    pub const fn new() -> Self {
        Self {
            counts: [0; 5],
            curtain_dropped: false,
            post_curtain_draw_misses: 0,
        }
    }

    /// Resets all stage counters and clears the curtain gate.
    #[inline]
    pub fn reset(&mut self) {
        *self = Self::new();
    }

    /// Signals that the loading curtain has dropped and active gameplay has begun.
    #[inline]
    pub fn mark_curtain_dropped(&mut self) {
        self.curtain_dropped = true;
    }

    /// Returns `true` once the loading curtain has dropped.
    #[inline]
    pub const fn is_curtain_dropped(&self) -> bool {
        self.curtain_dropped
    }

    /// Records `count` pipeline compile events for `stage`.
    ///
    /// Returns `true` if `curtain_dropped` is `true` and `stage == CompileStage::RuntimeDrawMiss`
    /// with `count > 0` (indicating a post-curtain shader compile hitch).
    pub fn record(&mut self, stage: CompileStage, count: u32) -> bool {
        if let Some(slot) = self.counts.get_mut(stage as usize) {
            *slot = slot.saturating_add(count);
        }
        if self.curtain_dropped && stage == CompileStage::RuntimeDrawMiss && count > 0 {
            self.post_curtain_draw_misses = self.post_curtain_draw_misses.saturating_add(count);
            return true;
        }
        false
    }

    /// Returns the monotonic counter for `stage`.
    #[inline]
    pub fn count(&self, stage: CompileStage) -> u32 {
        self.counts.get(stage as usize).copied().unwrap_or(0)
    }

    /// Returns all 5 stage counters in `[Canvas2d, MeshLoad, SurfaceAdd, RuntimeDrawMiss, AsyncSpec]` order.
    #[inline]
    pub const fn counts(&self) -> [u32; 5] {
        self.counts
    }

    /// Returns total `RuntimeDrawMiss` events observed after the loading curtain dropped.
    #[inline]
    pub const fn post_curtain_draw_misses(&self) -> u32 {
        self.post_curtain_draw_misses
    }
}

impl Default for PipelineCompileMonitor {
    #[inline]
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dag_dependencies_ewma_and_monotonic_progress() {
        let mut dag = BootWarmupDag::new(RendererBackendKind::WebGpu);
        dag.configure_phase(0, BootPhase::SceneDecode, 0, 1000, 4000);
        dag.configure_phase(1, BootPhase::PipelineWarmup, 1 << 0, 4000, 10_000);
        dag.set_frame_budget_us(4_000);

        let j0 = dag.add_job(10, 0, 0, 2_000, 3000, 0, 10).unwrap();
        let j1 = dag.add_job(11, 1, 1u64 << j0, 2_000, 7000, 1, 20).unwrap();
        assert_eq!(j0, 0);
        assert_eq!(j1, 1);

        let mut batch = [0u8; 8];
        // Only j0 is ready because j1 depends on j0 AND phase 1 depends on phase 0.
        let n = dag.next_ready_batch(&mut batch);
        assert_eq!(n, 1);
        assert_eq!(batch[0], j0);
        assert_eq!(dag.recommended_batch_size(), 0); // j0 is running, j1 blocked

        assert!(dag.complete_job(j0, 2_000));
        assert!(!dag.is_ready());
        let p_mid = dag.boot_progress_bps();
        assert!(p_mid > 0 && p_mid < 10_000);

        let n2 = dag.next_ready_batch(&mut batch);
        assert_eq!(n2, 1);
        assert_eq!(batch[0], j1);
        assert!(dag.complete_job(j1, 4_000));
        assert!(dag.is_ready());
        assert_eq!(dag.boot_phase(), BootPhase::Ready);
        assert_eq!(dag.boot_progress_bps(), 10_000);
        // EWMA: init 2000 -> (2000*3 + 4000)/4 = 2500
        assert_eq!(dag.ewma_job_us(), 2_500);
    }

    #[test]
    fn backend_watchdog_software_limits_stalls() {
        let mut dag = BootWarmupDag::new(RendererBackendKind::Software);
        assert_eq!(dag.watchdog_limit_us(), 2_500_000);
        dag.add_job(1, 0, 0, 5_000, 5000, 0, 1);
        dag.add_job(2, 0, 0, 5_000, 5000, 0, 1);

        dag.tick_elapsed(2_500_000);
        assert!(dag.is_watchdog_tripped());
        assert!(dag.is_ready());
        assert_eq!(dag.boot_progress_bps(), 10_000);

        let mut batch = [0u8; 4];
        assert_eq!(dag.next_ready_batch(&mut batch), 0);
    }

    #[test]
    fn compile_monitor_flags_post_curtain_misses() {
        let mut mon = PipelineCompileMonitor::new();
        assert!(!mon.record(CompileStage::AsyncSpec, 4));
        // Pre-curtain draw misses do not trigger post-curtain alert.
        assert!(!mon.record(CompileStage::RuntimeDrawMiss, 1));
        assert_eq!(mon.post_curtain_draw_misses(), 0);

        mon.mark_curtain_dropped();
        assert!(!mon.record(CompileStage::MeshLoad, 2));
        assert!(mon.record(CompileStage::RuntimeDrawMiss, 1));
        assert_eq!(mon.post_curtain_draw_misses(), 1);
        assert_eq!(mon.count(CompileStage::RuntimeDrawMiss), 2);
    }

    #[test]
    fn frame_budget_batches_multiple_jobs_within_budget() {
        let mut dag = BootWarmupDag::new(RendererBackendKind::WebGpu);
        dag.set_frame_budget_us(5_000);
        for i in 0..4u32 {
            dag.add_job(100 + i, 0, 0, 2_000, 2500, 0, 10).unwrap();
        }
        let mut batch = [0u8; 8];
        // 2 jobs * 2_000 = 4_000 <= 5_000 budget (3rd would be 6_000 > 5_000).
        let n1 = dag.next_ready_batch(&mut batch);
        assert_eq!(n1, 2);
        assert!(dag.complete_job(batch[0], 2_000));
        assert!(dag.complete_job(batch[1], 2_000));
        let n2 = dag.next_ready_batch(&mut batch);
        assert_eq!(n2, 2);
    }
}
