//! `#![no_std]` `#![forbid(unsafe_code)]` Rolling Frame Telemetry (`P50/P95/P99/max`) &
//! Asymmetric-Hysteresis Adaptive Quality Governor (`governor.rs`).
//!
//! Strictly presentation-only: never mutates physics timesteps or simulation state hashes,
//! never toggles topology-rebuilding post passes, and locks DPR/render-scale when CPU-bound.

/// Number of frame timing samples stored in [`FrameTelemetryRing`].
pub const TELEMETRY_WINDOW_FRAMES: usize = 256;

/// Governor operating mode (`POLISH_GOVERNOR_MODE_*`).
#[repr(u8)]
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum GovernorMode {
    Off = 0,
    AutoMobileOnly = 1,
    AutoAll = 2,
}

impl GovernorMode {
    #[inline]
    pub const fn from_u8(v: u8) -> Self {
        match v {
            1 => Self::AutoMobileOnly,
            2 => Self::AutoAll,
            _ => Self::Off,
        }
    }
}

/// CPU vs GPU bottleneck classification (`POLISH_BOUND_*`).
#[repr(u8)]
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum BoundClassification {
    Balanced = 0,
    GpuBound = 1,
    CpuBound = 2,
}

/// Single frame timing sample recorded into [`FrameTelemetryRing`].
const HIST_BUCKETS: usize = 128;

#[inline]
fn hist_bucket(us: u32) -> u8 {
    if us < 1024 {
        return (us >> 6) as u8;
    }
    let msb = 31u32 - us.leading_zeros();
    let oct = msb - 10;
    if oct >= 14 {
        return (HIST_BUCKETS - 1) as u8;
    }
    let sub = (us >> (msb - 3)) & 7;
    (16 + oct * 8 + sub) as u8
}

#[inline]
fn hist_bounds(bucket: usize) -> (u32, u32) {
    if bucket < 16 {
        let lo = (bucket as u32) * 64;
        return (lo, lo + 64);
    }
    let idx = bucket.min(HIST_BUCKETS - 1) - 16;
    let oct = (idx >> 3) as u32;
    let sub = (idx & 7) as u32;
    let base = 1024u32 << oct;
    let step = base >> 3;
    let lo = base + sub * step;
    (lo, lo + step)
}

fn hist_percentile(hist: &[u16; HIST_BUCKETS], total: usize, pct: usize) -> u32 {
    if total == 0 {
        return 0;
    }
    let target_idx = ((total - 1) * pct) / 100;
    let mut cum = 0usize;
    for (b, &raw_cnt) in hist.iter().enumerate() {
        let cnt = raw_cnt as usize;
        if cnt == 0 {
            continue;
        }
        if cum + cnt > target_idx {
            let (lo, hi) = hist_bounds(b);
            let in_bin = target_idx - cum;
            let width = (hi - lo) as u64;
            return lo + ((width * (2 * in_bin as u64 + 1)) / (2 * cnt as u64)) as u32;
        }
        cum += cnt;
    }
    0
}

#[repr(C)]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct FrameTimingSample {
    pub frame_us: u32,
    pub sim_us: u32,
    pub encode_us: u32,
    pub gpu_us: u32,
}

#[derive(Clone, Copy, Default)]
struct SampleBuckets {
    frame_b: u8,
    sim_b: u8,
    encode_b: u8,
    gpu_b: u8,
    has_gpu: bool,
}

/// Computed rolling percentiles across up to `256` recent frames.
#[repr(C)]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct TelemetryStats {
    pub p50_us: u32,
    pub p95_us: u32,
    pub p99_us: u32,
    pub max_us: u32,
    pub gpu_p95_us: u32,
    pub sim_p95_us: u32,
    pub encode_p95_us: u32,
    pub latest_sim_us: u32,
    pub hitch_count: u32,
    pub sample_count: u16,
}

/// Zero-allocation `256`-frame rolling telemetry buffer computing O(1) log-histogram
/// `P50 / P95 / P99` across frame, GPU, simulation, and encode timings with zero sorting.
pub struct FrameTelemetryRing {
    samples: [FrameTimingSample; TELEMETRY_WINDOW_FRAMES],
    sample_buckets: [SampleBuckets; TELEMETRY_WINDOW_FRAMES],
    frame_hist: [u16; HIST_BUCKETS],
    sim_hist: [u16; HIST_BUCKETS],
    encode_hist: [u16; HIST_BUCKETS],
    gpu_hist: [u16; HIST_BUCKETS],
    gpu_sample_count: usize,
    head: usize,
    count: usize,
    hitch_count: u32,
    target_frame_us: u32,
    cached: TelemetryStats,
}

impl FrameTelemetryRing {
    /// Default target frame budget (`16_667 us` for 60 Hz).
    pub const DEFAULT_TARGET_US: u32 = 16_667;

    /// Constructs an empty telemetry ring targeting `target_frame_us`.
    #[inline]
    pub const fn new(target_frame_us: u32) -> Self {
        let target = if target_frame_us > 0 {
            target_frame_us
        } else {
            Self::DEFAULT_TARGET_US
        };
        Self {
            samples: [FrameTimingSample {
                frame_us: 0,
                sim_us: 0,
                encode_us: 0,
                gpu_us: 0,
            }; TELEMETRY_WINDOW_FRAMES],
            sample_buckets: [SampleBuckets {
                frame_b: 0,
                sim_b: 0,
                encode_b: 0,
                gpu_b: 0,
                has_gpu: false,
            }; TELEMETRY_WINDOW_FRAMES],
            frame_hist: [0; HIST_BUCKETS],
            sim_hist: [0; HIST_BUCKETS],
            encode_hist: [0; HIST_BUCKETS],
            gpu_hist: [0; HIST_BUCKETS],
            gpu_sample_count: 0,
            head: 0,
            count: 0,
            hitch_count: 0,
            target_frame_us: target,
            cached: TelemetryStats {
                p50_us: 0,
                p95_us: 0,
                p99_us: 0,
                max_us: 0,
                gpu_p95_us: 0,
                sim_p95_us: 0,
                encode_p95_us: 0,
                latest_sim_us: 0,
                hitch_count: 0,
                sample_count: 0,
            },
        }
    }

    /// Resets all stored samples and clears the hitch counter.
    pub fn reset(&mut self, target_frame_us: u32) {
        *self = Self::new(target_frame_us);
    }

    /// Resets only the hitch counter (e.g. when the loading curtain drops).
    #[inline]
    pub fn reset_hitches(&mut self) {
        self.hitch_count = 0;
        self.cached.hitch_count = 0;
    }

    /// Updates target frame time in microseconds (e.g. `16_667` for 60 Hz, `8_333` for 120 Hz).
    #[inline]
    pub fn set_target_frame_us(&mut self, target_frame_us: u32) {
        if target_frame_us > 0 {
            self.target_frame_us = target_frame_us;
        }
    }

    /// Records a frame sample (`frame_us`, `sim_us`, `gpu_us`), counts hitches (`frame_us > 2 * target_us`
    /// when `count_hitch` is true), and updates O(1) histogram percentiles.
    #[inline]
    pub fn record(
        &mut self,
        frame_us: u32,
        sim_us: u32,
        gpu_us: u32,
        count_hitch: bool,
    ) -> TelemetryStats {
        self.record_detailed(frame_us, sim_us, 0, gpu_us, count_hitch)
    }

    /// Records a full frame sample (`frame_us`, `sim_us`, `encode_us`, `gpu_us`) in O(1) histogram time.
    pub fn record_detailed(
        &mut self,
        frame_us: u32,
        sim_us: u32,
        encode_us: u32,
        gpu_us: u32,
        count_hitch: bool,
    ) -> TelemetryStats {
        let mut max_evicted = false;
        if self.count == TELEMETRY_WINDOW_FRAMES {
            let old = self.samples[self.head];
            let old_b = self.sample_buckets[self.head];
            max_evicted = old.frame_us == self.cached.max_us;
            self.frame_hist[old_b.frame_b as usize] =
                self.frame_hist[old_b.frame_b as usize].saturating_sub(1);
            self.sim_hist[old_b.sim_b as usize] =
                self.sim_hist[old_b.sim_b as usize].saturating_sub(1);
            self.encode_hist[old_b.encode_b as usize] =
                self.encode_hist[old_b.encode_b as usize].saturating_sub(1);
            if old_b.has_gpu {
                self.gpu_hist[old_b.gpu_b as usize] =
                    self.gpu_hist[old_b.gpu_b as usize].saturating_sub(1);
                self.gpu_sample_count = self.gpu_sample_count.saturating_sub(1);
            }
        } else {
            self.count += 1;
        }

        let new_b = SampleBuckets {
            frame_b: hist_bucket(frame_us),
            sim_b: hist_bucket(sim_us),
            encode_b: hist_bucket(encode_us),
            gpu_b: hist_bucket(gpu_us),
            has_gpu: gpu_us > 0,
        };
        self.samples[self.head] = FrameTimingSample {
            frame_us,
            sim_us,
            encode_us,
            gpu_us,
        };
        self.sample_buckets[self.head] = new_b;
        self.frame_hist[new_b.frame_b as usize] += 1;
        self.sim_hist[new_b.sim_b as usize] += 1;
        self.encode_hist[new_b.encode_b as usize] += 1;
        if new_b.has_gpu {
            self.gpu_hist[new_b.gpu_b as usize] += 1;
            self.gpu_sample_count += 1;
        }
        self.head = (self.head + 1) % TELEMETRY_WINDOW_FRAMES;

        let hitch_threshold = (self.target_frame_us as u64).saturating_mul(2);
        if count_hitch && (frame_us as u64) > hitch_threshold {
            self.hitch_count = self.hitch_count.saturating_add(1);
        }

        let max_us = if max_evicted {
            let mut m = frame_us;
            for s in self.samples.get(..self.count).unwrap_or(&[]) {
                m = m.max(s.frame_us);
            }
            m
        } else {
            self.cached.max_us.max(frame_us)
        };

        self.recompute_percentiles(sim_us, max_us)
    }

    /// Returns the most recently computed percentile snapshot.
    #[inline]
    pub const fn stats(&self) -> TelemetryStats {
        self.cached
    }

    #[inline]
    pub const fn target_frame_us(&self) -> u32 {
        self.target_frame_us
    }

    fn recompute_percentiles(&mut self, latest_sim_us: u32, max_us: u32) -> TelemetryStats {
        let n = self.count;
        if n == 0 {
            return self.cached;
        }

        let p50_us = hist_percentile(&self.frame_hist, n, 50);
        let p95_us = hist_percentile(&self.frame_hist, n, 95);
        let p99_us = hist_percentile(&self.frame_hist, n, 99);
        let sim_p95_us = hist_percentile(&self.sim_hist, n, 95);
        let encode_p95_us = hist_percentile(&self.encode_hist, n, 95);
        let gpu_p95_us = hist_percentile(&self.gpu_hist, self.gpu_sample_count, 95);

        self.cached = TelemetryStats {
            p50_us,
            p95_us,
            p99_us,
            max_us,
            gpu_p95_us,
            sim_p95_us,
            encode_p95_us,
            latest_sim_us,
            hitch_count: self.hitch_count,
            sample_count: n as u16,
        };
        self.cached
    }
}

impl Default for FrameTelemetryRing {
    #[inline]
    fn default() -> Self {
        Self::new(Self::DEFAULT_TARGET_US)
    }
}

/// Configuration for [`AdaptiveQualityGovernor`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct GovernorConfig {
    pub mode: GovernorMode,
    pub is_mobile: bool,
    pub deterministic_lock: bool,
    pub target_frame_us: u32,
    pub render_scale_min_q8: u16,
    pub lod_bias_min_q8: u16,
    pub lod_bias_max_q8: u16,
    pub vfx_budget_min_q8: u16,
    pub downgrade_frames: u16,
    pub upgrade_frames: u16,
    pub cooldown_frames: u16,
}

impl GovernorConfig {
    pub const Q8_ONE: u16 = 256;
    pub const DEFAULT_RENDER_SCALE_MIN_Q8: u16 = 171; // ~0.668
    pub const DEFAULT_LOD_BIAS_MIN_Q8: u16 = 192; // 0.75
    pub const DEFAULT_LOD_BIAS_MAX_Q8: u16 = 384; // 1.50
    pub const DEFAULT_VFX_BUDGET_MIN_Q8: u16 = 64; // 0.25
    pub const DEFAULT_DOWNGRADE_FRAMES: u16 = 45;
    pub const DEFAULT_UPGRADE_FRAMES: u16 = 180;
    pub const DEFAULT_COOLDOWN_FRAMES: u16 = 90;

    #[inline]
    pub const fn new(mode: GovernorMode, is_mobile: bool, target_frame_us: u32) -> Self {
        Self {
            mode,
            is_mobile,
            deterministic_lock: false,
            target_frame_us: if target_frame_us > 0 {
                target_frame_us
            } else {
                FrameTelemetryRing::DEFAULT_TARGET_US
            },
            render_scale_min_q8: Self::DEFAULT_RENDER_SCALE_MIN_Q8,
            lod_bias_min_q8: Self::DEFAULT_LOD_BIAS_MIN_Q8,
            lod_bias_max_q8: Self::DEFAULT_LOD_BIAS_MAX_Q8,
            vfx_budget_min_q8: Self::DEFAULT_VFX_BUDGET_MIN_Q8,
            downgrade_frames: Self::DEFAULT_DOWNGRADE_FRAMES,
            upgrade_frames: Self::DEFAULT_UPGRADE_FRAMES,
            cooldown_frames: Self::DEFAULT_COOLDOWN_FRAMES,
        }
    }
}

impl Default for GovernorConfig {
    #[inline]
    fn default() -> Self {
        Self::new(
            GovernorMode::AutoMobileOnly,
            false,
            FrameTelemetryRing::DEFAULT_TARGET_US,
        )
    }
}

/// Asymmetric-hysteresis presentation-only adaptive quality governor.
///
/// Continuously adjusts `render_scale_q8` (`[171..=256]` step `-13`), `lod_bias_q8`
/// (`[192..=384]`), and `vfx_budget_q8` (`[64..=256]`) without ever emitting topology-mutating
/// pipeline flags or altering simulation determinism.
#[derive(Clone, Copy, Debug)]
pub struct AdaptiveQualityGovernor {
    cfg: GovernorConfig,
    render_scale_q8: u16,
    lod_bias_q8: u16,
    vfx_budget_q8: u16,
    governor_tier: u8,
    bound: BoundClassification,
    over_budget_streak: u16,
    under_budget_streak: u16,
    cooldown_remaining: u16,
}

impl AdaptiveQualityGovernor {
    pub const RENDER_SCALE_STEP_Q8: u16 = 13;
    pub const LOD_BIAS_STEP_Q8: u16 = 16;
    pub const VFX_BUDGET_STEP_Q8: u16 = 32;

    /// Initializes the governor at nominal `1.0` (`256` Q8.8) quality levels.
    #[inline]
    pub const fn new(cfg: GovernorConfig) -> Self {
        Self {
            cfg,
            render_scale_q8: GovernorConfig::Q8_ONE,
            lod_bias_q8: GovernorConfig::Q8_ONE,
            vfx_budget_q8: GovernorConfig::Q8_ONE,
            governor_tier: 0,
            bound: BoundClassification::Balanced,
            over_budget_streak: 0,
            under_budget_streak: 0,
            cooldown_remaining: 0,
        }
    }

    /// Resets quality levels to `1.0` and applies `cfg`.
    pub fn configure(&mut self, cfg: GovernorConfig) {
        self.cfg = cfg;
        if !self.is_active() {
            self.force_nominal();
        } else {
            self.clamp_outputs();
        }
    }

    /// Enables or disables `deterministic_lock`, immediately snapping outputs to `1.0` (`256`).
    pub fn set_deterministic_lock(&mut self, locked: bool) {
        self.cfg.deterministic_lock = locked;
        if locked {
            self.force_nominal();
        }
    }

    /// Updates the governor's target frame budget in microseconds when `target_frame_us > 0`.
    pub fn set_target_frame_us(&mut self, target_frame_us: u32) {
        if target_frame_us > 0 {
            self.cfg.target_frame_us = target_frame_us;
        }
    }

    /// Returns `true` when the governor is actively allowed to scale presentation quality.
    #[inline]
    pub const fn is_active(&self) -> bool {
        if self.cfg.deterministic_lock {
            return false;
        }
        match self.cfg.mode {
            GovernorMode::Off => false,
            GovernorMode::AutoMobileOnly => self.cfg.is_mobile,
            GovernorMode::AutoAll => true,
        }
    }

    /// Evaluates one frame using the latest [`TelemetryStats`] and returns `true` if any output knob changed.
    pub fn step(&mut self, stats: &TelemetryStats) -> bool {
        let target = self.cfg.target_frame_us.max(1) as u64;
        let cpu_bound_threshold = (target * 55) / 100;
        let gpu_bound_threshold = (target * 65) / 100;
        let over_threshold = (target * 115) / 100;
        let under_threshold = (target * 80) / 100;

        let cpu_p95_us = (stats.sim_p95_us as u64).saturating_add(stats.encode_p95_us as u64);
        let is_cpu_bound = cpu_p95_us >= cpu_bound_threshold;
        self.bound = if is_cpu_bound {
            BoundClassification::CpuBound
        } else if (stats.gpu_p95_us as u64) >= gpu_bound_threshold
            || (stats.p95_us as u64) > over_threshold
        {
            BoundClassification::GpuBound
        } else {
            BoundClassification::Balanced
        };

        if !self.is_active() || stats.sample_count == 0 {
            let changed = self.render_scale_q8 != GovernorConfig::Q8_ONE
                || self.lod_bias_q8 != GovernorConfig::Q8_ONE
                || self.vfx_budget_q8 != GovernorConfig::Q8_ONE;
            self.force_nominal();
            return changed;
        }

        if self.cooldown_remaining > 0 {
            self.cooldown_remaining -= 1;
        }

        let p95 = stats.p95_us as u64;
        if p95 > over_threshold {
            self.over_budget_streak = self.over_budget_streak.saturating_add(1);
            self.under_budget_streak = 0;
        } else if p95 < under_threshold {
            self.under_budget_streak = self.under_budget_streak.saturating_add(1);
            self.over_budget_streak = 0;
        } else {
            self.over_budget_streak = 0;
            self.under_budget_streak = 0;
        }

        if self.cooldown_remaining > 0 {
            return false;
        }

        let down_need = self.cfg.downgrade_frames.max(1);
        let up_need = self.cfg.upgrade_frames.max(1);
        let mut changed = false;

        if self.over_budget_streak >= down_need {
            changed = self.step_downgrade(is_cpu_bound);
        } else if self.under_budget_streak >= up_need {
            changed = self.step_upgrade();
        }

        if changed {
            self.cooldown_remaining = self.cfg.cooldown_frames;
            self.over_budget_streak = 0;
            self.under_budget_streak = 0;
            self.update_diagnostic_tier();
        }

        changed
    }

    #[inline]
    pub const fn render_scale_q8(&self) -> u16 {
        self.render_scale_q8
    }

    #[inline]
    pub const fn lod_bias_q8(&self) -> u16 {
        self.lod_bias_q8
    }

    #[inline]
    pub const fn vfx_budget_q8(&self) -> u16 {
        self.vfx_budget_q8
    }

    #[inline]
    pub fn lod_bias_f32(&self) -> f32 {
        (self.lod_bias_q8 as f32) / (GovernorConfig::Q8_ONE as f32)
    }

    #[inline]
    pub const fn governor_tier(&self) -> u8 {
        self.governor_tier
    }

    #[inline]
    pub const fn bound_classification(&self) -> BoundClassification {
        self.bound
    }

    #[inline]
    pub const fn deterministic_lock(&self) -> bool {
        self.cfg.deterministic_lock
    }

    #[inline]
    pub const fn config(&self) -> &GovernorConfig {
        &self.cfg
    }

    fn force_nominal(&mut self) {
        self.render_scale_q8 = GovernorConfig::Q8_ONE;
        self.lod_bias_q8 = GovernorConfig::Q8_ONE;
        self.vfx_budget_q8 = GovernorConfig::Q8_ONE;
        self.governor_tier = 0;
        self.over_budget_streak = 0;
        self.under_budget_streak = 0;
        self.cooldown_remaining = 0;
    }

    fn clamp_outputs(&mut self) {
        let rs_min = self
            .cfg
            .render_scale_min_q8
            .clamp(171, GovernorConfig::Q8_ONE);
        let lb_min = self.cfg.lod_bias_min_q8.clamp(192, GovernorConfig::Q8_ONE);
        let lb_max = self.cfg.lod_bias_max_q8.clamp(GovernorConfig::Q8_ONE, 384);
        let vfx_min = self.cfg.vfx_budget_min_q8.clamp(64, GovernorConfig::Q8_ONE);

        self.render_scale_q8 = self.render_scale_q8.clamp(rs_min, GovernorConfig::Q8_ONE);
        self.lod_bias_q8 = self.lod_bias_q8.clamp(lb_min, lb_max);
        self.vfx_budget_q8 = self.vfx_budget_q8.clamp(vfx_min, GovernorConfig::Q8_ONE);
        self.update_diagnostic_tier();
    }

    fn step_downgrade(&mut self, is_cpu_bound: bool) -> bool {
        let rs_min = self
            .cfg
            .render_scale_min_q8
            .clamp(171, GovernorConfig::Q8_ONE);
        let lb_min = self.cfg.lod_bias_min_q8.clamp(192, GovernorConfig::Q8_ONE);
        let vfx_min = self.cfg.vfx_budget_min_q8.clamp(64, GovernorConfig::Q8_ONE);

        // CRITICAL: Never drop DPR/renderScale when CPU-bound!
        if !is_cpu_bound && self.render_scale_q8 > rs_min {
            let next = self
                .render_scale_q8
                .saturating_sub(Self::RENDER_SCALE_STEP_Q8)
                .max(rs_min);
            if next != self.render_scale_q8 {
                self.render_scale_q8 = next;
                return true;
            }
        }
        if self.lod_bias_q8 > lb_min {
            let next = self
                .lod_bias_q8
                .saturating_sub(Self::LOD_BIAS_STEP_Q8)
                .max(lb_min);
            if next != self.lod_bias_q8 {
                self.lod_bias_q8 = next;
                return true;
            }
        }
        if self.vfx_budget_q8 > vfx_min {
            let next = self
                .vfx_budget_q8
                .saturating_sub(Self::VFX_BUDGET_STEP_Q8)
                .max(vfx_min);
            if next != self.vfx_budget_q8 {
                self.vfx_budget_q8 = next;
                return true;
            }
        }
        false
    }

    fn step_upgrade(&mut self) -> bool {
        if self.vfx_budget_q8 < GovernorConfig::Q8_ONE {
            self.vfx_budget_q8 = self
                .vfx_budget_q8
                .saturating_add(Self::VFX_BUDGET_STEP_Q8)
                .min(GovernorConfig::Q8_ONE);
            return true;
        }
        if self.lod_bias_q8 < GovernorConfig::Q8_ONE {
            self.lod_bias_q8 = self
                .lod_bias_q8
                .saturating_add(Self::LOD_BIAS_STEP_Q8)
                .min(GovernorConfig::Q8_ONE);
            return true;
        }
        if self.render_scale_q8 < GovernorConfig::Q8_ONE {
            self.render_scale_q8 = self
                .render_scale_q8
                .saturating_add(Self::RENDER_SCALE_STEP_Q8)
                .min(GovernorConfig::Q8_ONE);
            return true;
        }
        false
    }

    fn update_diagnostic_tier(&mut self) {
        if self.render_scale_q8 >= GovernorConfig::Q8_ONE
            && self.lod_bias_q8 >= GovernorConfig::Q8_ONE
            && self.vfx_budget_q8 >= GovernorConfig::Q8_ONE
        {
            self.governor_tier = 0;
        } else if self.vfx_budget_q8 < GovernorConfig::Q8_ONE {
            self.governor_tier = 3;
        } else if self.lod_bias_q8 < GovernorConfig::Q8_ONE {
            self.governor_tier = 2;
        } else {
            self.governor_tier = 1;
        }
    }
}

impl Default for AdaptiveQualityGovernor {
    #[inline]
    fn default() -> Self {
        Self::new(GovernorConfig::default())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn telemetry_ring_histogram_percentiles_and_hitches() {
        let mut ring = FrameTelemetryRing::new(16_667);
        for i in 1..=100u32 {
            let gpu = i * 50;
            let stats = ring.record_detailed(i * 100, 1_000, 400, gpu, true);
            if i == 100 {
                assert_eq!(stats.sample_count, 100);
                // Uniform 100..=10_000: P50 ~ 5_000, P95 ~ 9_500, P99 ~ 9_900 within bin resolution (<= 6.5%)
                assert!(
                    (stats.p50_us as i32 - 5_000).abs() <= 350,
                    "p50={}",
                    stats.p50_us
                );
                assert!(
                    (stats.p95_us as i32 - 9_500).abs() <= 450,
                    "p95={}",
                    stats.p95_us
                );
                assert!(
                    (stats.p99_us as i32 - 9_900).abs() <= 450,
                    "p99={}",
                    stats.p99_us
                );
                assert_eq!(stats.max_us, 10_000);
                assert!(
                    (stats.gpu_p95_us as i32 - 4_750).abs() <= 350,
                    "gpu_p95={}",
                    stats.gpu_p95_us
                );
                assert!((stats.sim_p95_us as i32 - 1_000).abs() <= 64);
                assert!((stats.encode_p95_us as i32 - 400).abs() <= 64);
                assert_eq!(stats.hitch_count, 0);
            }
        }
        // Hitch > 2 * 16_667 = 33_334
        let stats_hitch = ring.record(40_000, 2_000, 35_000, true);
        assert_eq!(stats_hitch.hitch_count, 1);

        // Single-frame GC pause spike must NOT flip governor to CpuBound!
        let mut gc_ring = FrameTelemetryRing::new(16_667);
        let mut gc_gov =
            AdaptiveQualityGovernor::new(GovernorConfig::new(GovernorMode::AutoAll, false, 16_667));
        for _ in 0..40 {
            let st = gc_ring.record_detailed(4_000, 1_200, 500, 2_000, true);
            gc_gov.step(&st);
        }
        let gc_spike = gc_ring.record_detailed(45_000, 30_000, 1_000, 2_000, true);
        gc_gov.step(&gc_spike);
        assert_ne!(
            gc_gov.bound_classification(),
            BoundClassification::CpuBound,
            "1-frame GC pause spike caused CpuBound false positive: sim_p95={}",
            gc_spike.sim_p95_us
        );
    }

    #[test]
    fn governor_cpu_bound_lock_hysteresis_and_deterministic_lock() {
        let target = 16_667u32;
        let mut ring = FrameTelemetryRing::new(target);
        let mut gov =
            AdaptiveQualityGovernor::new(GovernorConfig::new(GovernorMode::AutoAll, false, target));

        // 1. CPU-bound spike (sim_us >= 55% of target): render_scale_q8 MUST NEVER drop!
        for _ in 0..50 {
            let s = ring.record(25_000, 10_000, 4_000, true);
            gov.step(&s);
        }
        assert_eq!(gov.bound_classification(), BoundClassification::CpuBound);
        assert_eq!(gov.render_scale_q8(), 256); // protected!
        assert!(gov.lod_bias_q8() < 256); // lod_bias drops instead

        // 2. Deterministic lock immediately forces all outputs back to 1.0 (256) and ignores pressure.
        gov.set_deterministic_lock(true);
        assert_eq!(gov.render_scale_q8(), 256);
        assert_eq!(gov.lod_bias_q8(), 256);
        assert_eq!(gov.vfx_budget_q8(), 256);
        let s = ring.record(30_000, 2_000, 28_000, true);
        assert!(!gov.step(&s));
        assert_eq!(gov.render_scale_q8(), 256);

        // 3. GPU-bound asymmetric hysteresis: 45 frames over 115% -> 1 step down, cooldown 90,
        //    180 frames under 80% -> 1 step up.
        ring.reset(target);
        let mut gov_gpu =
            AdaptiveQualityGovernor::new(GovernorConfig::new(GovernorMode::AutoAll, false, target));
        for f in 1..=44 {
            let st = ring.record(22_000, 2_000, 20_000, true);
            assert!(!gov_gpu.step(&st), "must not step before 45 frames (f={f})");
        }
        let st45 = ring.record(22_000, 2_000, 20_000, true);
        assert!(gov_gpu.step(&st45));
        assert_eq!(gov_gpu.render_scale_q8(), 256 - 13);

        // Cooldown of 90 frames blocks another downgrade even under heavy GPU load.
        for _ in 0..89 {
            let st = ring.record(25_000, 2_000, 23_000, true);
            assert!(!gov_gpu.step(&st));
        }

        // Feed fast frames (< 80% target = 13_333 us): takes >= 180 consecutive frames (plus ring shift) to upgrade.
        ring.reset(target);
        let mut upgraded = false;
        for f in 1..=200 {
            let st = ring.record(10_000, 1_000, 8_000, true);
            if gov_gpu.step(&st) {
                assert!(f >= 180, "upgraded too early at frame {f}");
                upgraded = true;
                break;
            }
        }
        assert!(upgraded);
        assert_eq!(gov_gpu.render_scale_q8(), 256);
    }
}
