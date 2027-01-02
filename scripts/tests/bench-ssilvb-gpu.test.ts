import { describe, expect, it } from 'vitest';
import {
  compute2dResidualPsd,
  computeEdgeMaskedTemporalShimmer,
  computeRgbErrorMetrics,
  computeSsim,
  computeTemporalShimmer,
  decodeFloat16,
  linearToSrgb01,
  median,
  percentile,
  srgbByteToLinear,
  summarizeGpuFrames,
} from '../bench-ssilvb-gpu.mjs';

describe('scripts/bench-ssilvb-gpu.mjs — Quantitative Visual, Frequency & Temporal Metrics', () => {
  it('round-trips sRGB <-> linear transfer and handles median/percentile edge cases', () => {
    for (let u = 0; u <= 255; u += 17) {
      const lin = srgbByteToLinear(u);
      expect(lin).toBeGreaterThanOrEqual(0);
      expect(lin).toBeLessThanOrEqual(1);
      expect(linearToSrgb01(lin) * 255).toBeCloseTo(u, 4);
    }

    expect(Number.isNaN(median([]))).toBe(true);
    expect(Number.isNaN(percentile([], 0.95))).toBe(true);
    expect(median([10, Number.NaN, 2, 6])).toBe(6);
    expect(median([1, 2, 3, 4])).toBe(2.5);
    expect(percentile([1, 2, 3, 4, 5], 0.95)).toBe(4);
    expect(percentile([1, 2, 3, 4, 5], 1.0)).toBe(5);
  });

  it('computes exact PSNR, MSE, MAE, bias & SSIM on analytical test images', () => {
    const w = 32;
    const h = 32;
    const refRgb = new Float64Array(w * h * 3).fill(0.5);
    const candRgb = new Float64Array(w * h * 3).fill(0.6); // constant +0.1 error -> MSE = 0.01 -> PSNR = 20 dB

    const err = computeRgbErrorMetrics(candRgb, refRgb);
    expect(err.mse).toBeCloseTo(0.01, 10);
    expect(err.rmse).toBeCloseTo(0.1, 10);
    expect(err.mae).toBeCloseTo(0.1, 10);
    expect(err.psnrDb).toBeCloseTo(20.0, 6);
    expect(err.biasPct).toBeCloseTo(20.0, 6);

    const exact = computeRgbErrorMetrics(refRgb, refRgb);
    expect(exact.mse).toBe(0);
    expect(exact.psnrDb).toBe(120);

    // SSIM: identical textured image = 1.0, corrupted image < 0.7
    const lumaRef = new Float64Array(w * h);
    const lumaNoisy = new Float64Array(w * h);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const v = 0.5 + 0.35 * Math.sin((x * 2 * Math.PI) / 16) * Math.cos((y * 2 * Math.PI) / 16);
        lumaRef[y * w + x] = v;
        lumaNoisy[y * w + x] = 1.0 - v;
      }
    }
    expect(computeSsim(lumaRef, lumaRef, w, h)).toBeCloseTo(1.0, 10);
    expect(computeSsim(lumaNoisy, lumaRef, w, h)).toBeLessThan(0.2);
  });

  it('satisfies Parseval theorem and isolates low/mid/high radial spatial frequency bands in 2D Residual PSD', () => {
    const n = 64;
    const zeros = new Float64Array(n * n);

    const makeWave = (cyclesAcrossN: number) => {
      const img = new Float64Array(n * n);
      for (let y = 0; y < n; y++) {
        for (let x = 0; x < n; x++) {
          img[y * n + x] = Math.cos((2 * Math.PI * cyclesAcrossN * x) / n);
        }
      }
      return img;
    };

    // Low freq: f = 2/64 = 1/32 < 1/16 cyc/px
    const psdLow = compute2dResidualPsd(makeWave(2), zeros, n, n, 64);
    expect(psdLow.totalAcPower).toBeCloseTo(0.5, 6); // Parseval: mean(cos^2) = 0.5
    expect(psdLow.lowBandPct).toBeCloseTo(100.0, 5);

    // Mid freq: f = 8/64 = 1/8 in [1/16, 1/4) cyc/px
    const psdMid = compute2dResidualPsd(makeWave(8), zeros, n, n, 64);
    expect(psdMid.totalAcPower).toBeCloseTo(0.5, 6);
    expect(psdMid.midBandPct).toBeCloseTo(100.0, 5);

    // High freq: f = 24/64 = 3/8 >= 1/4 cyc/px
    const psdHigh = compute2dResidualPsd(makeWave(24), zeros, n, n, 64);
    expect(psdHigh.totalAcPower).toBeCloseTo(0.5, 6);
    expect(psdHigh.highBandPct).toBeCloseTo(100.0, 5);
  });

  it('computes exact temporal shimmer std-dev across stationary frames', () => {
    // Alternating +/- 0.1 around 0.5 across 64 frames -> sample std = sqrt(64/63) * 0.1
    const frames: Float64Array[] = [];
    for (let t = 0; t < 64; t++) {
      const val = t % 2 === 0 ? 0.4 : 0.6;
      frames.push(new Float64Array(16).fill(val));
    }
    const res = computeTemporalShimmer(frames);
    const expectedStd = Math.sqrt(64 / 63) * 0.1;
    expect(res.frameCount).toBe(64);
    expect(res.meanPixelStd01).toBeCloseTo(expectedStd, 6);
    expect(res.p95PixelStd01).toBeCloseTo(expectedStd, 6);
    expect(res.frameMeanStd01).toBeCloseTo(expectedStd, 6);
    expect(res.meanPixelStd255).toBeCloseTo(expectedStd * 255, 4);

    // Single-frame edge case returns zeros cleanly
    expect(computeTemporalShimmer([new Float64Array(4)]).meanPixelStd01).toBe(0);
  });

  it('decodes IEEE-754 float16 (normal, subnormal, negative, zero, Inf/NaN) accurately', () => {
    expect(decodeFloat16(0x0000)).toBe(0);
    expect(decodeFloat16(0x8000)).toBe(0);
    expect(decodeFloat16(0x3c00)).toBeCloseTo(1.0, 6);
    expect(decodeFloat16(0xbc00)).toBeCloseTo(-1.0, 6);
    expect(decodeFloat16(0x3800)).toBeCloseTo(0.5, 6);
    expect(decodeFloat16(0x4200)).toBeCloseTo(3.0, 6);
    expect(decodeFloat16(0x0001)).toBeCloseTo(Math.pow(2, -24), 10); // smallest positive subnormal
    expect(decodeFloat16(0x7c00)).toBe(0); // +Inf sanitized to 0
    expect(decodeFloat16(0x7e00)).toBe(0); // NaN sanitized to 0
  });

  it('attributes WebGPU timestamp passes cleanly without conflating PrePass, scenePass, swapchain, HiZSsr, or HiZNear compute', () => {
    const sampleFrame = {
      wallMs: 11.2,
      totalPassMs: 3.124,
      spanMs: 6.5,
      entries: [
        { kind: 'compute' as const, label: 'computeGroup_1108', colorCount: 0, hasDepth: false, w: 0, h: 0, fmt: '', durMs: 0.012 },
        { kind: 'render' as const, label: 'swapchain', colorCount: 1, hasDepth: true, w: 1920, h: 1080, fmt: '', durMs: 0.04 },
        { kind: 'render' as const, label: 'GtaoSsilvb / RawTrace_BlurH (RGBA16F)', colorCount: 1, hasDepth: false, w: 960, h: 540, fmt: 'rgba16float', durMs: 0.302 },
        { kind: 'render' as const, label: 'output', colorCount: 1, hasDepth: true, w: 1920, h: 1080, fmt: 'rgba16float', durMs: 0.213 },
        { kind: 'compute' as const, label: 'computeGroup_20156', colorCount: 0, hasDepth: false, w: 0, h: 0, fmt: '', durMs: 0.032 },
        { kind: 'compute' as const, label: 'computeGroup_1075', colorCount: 0, hasDepth: false, w: 0, h: 0, fmt: '', durMs: 0.011 },
        { kind: 'render' as const, label: 'output', colorCount: 1, hasDepth: true, w: 1920, h: 1080, fmt: 'rgba16float', durMs: 0.477 },
        { kind: 'render' as const, label: 'Shadow / Depth', colorCount: 0, hasDepth: true, w: 2048, h: 2048, fmt: 'depth24plus', durMs: 0.22 },
        { kind: 'compute' as const, label: 'computeGroup_460747', colorCount: 0, hasDepth: false, w: 0, h: 0, fmt: '', durMs: 0.031 },
        { kind: 'compute' as const, label: 'computeGroup_460753', colorCount: 0, hasDepth: false, w: 0, h: 0, fmt: '', durMs: 0.013 },
        { kind: 'render' as const, label: 'GtaoSsilvb / HistoryB / Color (RGBA16F)', colorCount: 2, hasDepth: false, w: 960, h: 540, fmt: 'rgba16float', durMs: 0.048 },
        { kind: 'render' as const, label: 'GtaoSsilvb / RawTrace_BlurH (RGBA16F)', colorCount: 1, hasDepth: false, w: 960, h: 540, fmt: 'rgba16float', durMs: 0.028 },
        { kind: 'render' as const, label: 'GtaoSsilvb / Denoised (RGBA16F)', colorCount: 1, hasDepth: false, w: 960, h: 540, fmt: 'rgba16float', durMs: 0.02 },
        { kind: 'render' as const, label: 'HiZSsr / Trace (RGBA16F)', colorCount: 1, hasDepth: false, w: 960, h: 540, fmt: 'rgba16float', durMs: 0.067 },
        { kind: 'render' as const, label: 'output', colorCount: 1, hasDepth: true, w: 1920, h: 1080, fmt: 'rgba16float', durMs: 1.584 },
        { kind: 'render' as const, label: 'PrevHdrPyramid / Mip 0', colorCount: 1, hasDepth: false, w: 960, h: 540, fmt: 'rg11b10ufloat', durMs: 0.035 },
      ],
    };

    const summary = summarizeGpuFrames([sampleFrame]);
    expect(summary.timingSource).toBe('timestamp-query');
    expect(summary.ssilvbTraceMs).toBeCloseTo(0.302, 4);
    expect(summary.ssilvbTemporalMs).toBeCloseTo(0.048, 4);
    expect(summary.ssilvbBlurHMs).toBeCloseTo(0.028, 4);
    expect(summary.ssilvbBlurVMs).toBeCloseTo(0.02, 4);
    expect(summary.ssilvbTotalMs).toBeCloseTo(0.398, 4);
    expect(summary.prePassMs).toBeCloseTo(0.213 + 0.477, 4);
    expect(summary.scenePassMs).toBeCloseTo(1.584, 4);
    expect(summary.swapchainMs).toBeCloseTo(0.04, 4);
    expect(summary.hiZFarCullMs).toBeCloseTo(0.032 + 0.011, 4);
    expect(summary.hiZNearMs).toBeCloseTo(0.031 + 0.013, 4);
    expect(summary.ssrMs).toBeCloseTo(0.067, 4);
    expect(summary.prevHdrMs).toBeCloseTo(0.035, 4);

    // Fallback when timestamp-query is missing or quantized to 0 (no NaNs, uses queueSyncMs/wallFrames)
    const fallbackNoTs = summarizeGpuFrames([], {
      wallFrames: [16.2, 16.6, 16.4],
      queueSyncMs: [4.1, 4.3, 4.2],
    });
    expect(fallbackNoTs.timingSource).toBe('queue-sync-wall');
    expect(fallbackNoTs.totalPassMs).toBeCloseTo(4.2, 4);
    expect(fallbackNoTs.wallMs).toBeCloseTo(16.4, 4);
    expect(Number.isFinite(fallbackNoTs.ssilvbTotalMs)).toBe(true);

    const quantizedFrame = {
      ...sampleFrame,
      totalPassMs: 0,
      spanMs: 0,
      entries: sampleFrame.entries.map((e) => ({ ...e, durMs: 0 })),
    };
    const fallbackQuantized = summarizeGpuFrames([quantizedFrame], {
      wallFrames: [11.5],
      queueSyncMs: [3.25],
    });
    expect(fallbackQuantized.timingSource).toBe('queue-sync-wall');
    expect(fallbackQuantized.totalPassMs).toBeCloseTo(3.25, 4);

    // When hiZOcclusion is OFF (single prePass entry), compute passes are NOT conflated into hiZFarCullMs,
    // and when hiZNearActive is false, unlabeled compute passes are NOT conflated into hiZNearMs.
    const singlePrePass = {
      wallMs: 8.5,
      totalPassMs: 1.5,
      spanMs: 2.0,
      entries: [
        { kind: 'render' as const, label: 'output', colorCount: 1, hasDepth: true, w: 1920, h: 1080, fmt: 'rgba16float', durMs: 0.4 },
        { kind: 'compute' as const, label: 'computeGroup_999', colorCount: 0, hasDepth: false, w: 0, h: 0, fmt: '', durMs: 0.25 },
        { kind: 'render' as const, label: 'output', colorCount: 1, hasDepth: true, w: 1920, h: 1080, fmt: 'rgba16float', durMs: 0.85 },
      ],
    };
    const singleNoHiZ = summarizeGpuFrames([singlePrePass], {
      hiZNearActive: false,
      hiZOcclusionActive: false,
    });
    expect(singleNoHiZ.hiZFarCullMs).toBe(0);
    expect(singleNoHiZ.hiZNearMs).toBe(0);

    // Edge-masked temporal shimmer isolates silhouette oscillation from flat regions
    const edgeFrames: Float64Array[] = [];
    for (let t = 0; t < 16; t++) {
      const f = new Float64Array(8 * 8).fill(0.2);
      for (let y = 0; y < 8; y++) {
        for (let x = 4; x < 8; x++) {
          f[y * 8 + x] = x === 4 ? (t % 2 === 0 ? 0.8 : 0.9) : 0.85;
        }
      }
      edgeFrames.push(f);
    }
    const edgeShimmer = computeEdgeMaskedTemporalShimmer(edgeFrames, 8, 8, 0.06);
    expect(edgeShimmer.edgePixelCount).toBeGreaterThan(0);
    expect(edgeShimmer.edgeMeanPixelStd255).toBeGreaterThan(edgeShimmer.flatMeanPixelStd255);
  });
});
