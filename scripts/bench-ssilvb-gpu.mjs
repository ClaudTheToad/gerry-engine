#!/usr/bin/env node
/**
 * Empirical Hardware WebGPU Benchmark & Visual/Temporal Quality Verifier for F2a
 * (`EngineGtaoSsilvbNode` — GTAO + 32-Bit Cosine-CDF SSILVB).
 *
 * Uses non-invasive WebGPU `timestamp-query` hooks (in Mode B `?forceModeB=1`) to measure
 * true hardware GPU execution times in milliseconds (`ms`, never averaged FPS), plus direct
 * GPU `copyTextureToBuffer` readback of both the linear HDR `GtaoSsilvb / Denoised (RGBA16F)`
 * buffer (zero post-FX / quantization contamination) and the final swapchain on Foundry 3D:
 *   - GPU Performance Matrix:
 *       * GI OFF vs GI ON across 720p / 1080p / 1440p (`high-60hz` + opt-in `competitive-120hz`)
 *       * World radius sweep (`1.5 m` / `3.5 m` / `7.0 m` / `12.0 m`) verifying `hiZNear` cache invariance
 *       * Isolated pass breakdown (`Trace`, `Temporal`, `BlurH`, `BlurV`, `PrePass`, `scenePass`, `HiZNear`, `PrevHdr`, `SSR`, `TAA`)
 *   - Quantitative Visual & Temporal Quality on Foundry 3D:
 *       * Direct linear HDR `GtaoSsilvb / Denoised (RGBA16F)` live SSILVB vs uniform-phase converged
 *         static reference (`PSNR_indirect`, `SSIM`, `2D Residual PSD`, linear energy bias)
 *       * Full-res `'gi'` G-buffer isolation verification (post-FX neutralized)
 *       * 64-frame stationary shimmer temporal std-dev (direct `RGBA16F` SSILVB under SMAA & TAAU 0.75x + full PBR)
 *       * Exact-frame camera-orbit & `>20 m` cut convergence (direct `RGBA16F` SSILVB & full PBR, SMAA & TAAU 0.75x)
 *
 * Usage:
 *   node scripts/bench-ssilvb-gpu.mjs [--json] [--perf-only] [--quality-only]
 *                                     [--runs 3] [--frames 96] [--warmup 24] [--ref-frames 192]
 *                                     [--port 0] [--url http://127.0.0.1:4173]
 *                                     [--out test-results/ssilvb-empirical.json]
 */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

// ---------------------------------------------------------------------------
// Pure quantitative image / frequency / temporal / pass-attribution helpers
// (exported for unit tests in scripts/tests/bench-ssilvb-gpu.test.ts)
// ---------------------------------------------------------------------------

/** Decodes an IEEE-754 binary16 (uint16) value into a finite JS number (NaN/Inf -> 0). */
export function decodeFloat16(h) {
  const s = (h & 0x8000) !== 0 ? -1 : 1;
  const e = (h >>> 10) & 0x1f;
  const f = h & 0x03ff;
  if (e === 0) {
    return f === 0 ? 0 : s * Math.pow(2, -14) * (f / 1024);
  }
  if (e === 31) {
    return 0;
  }
  return s * Math.pow(2, e - 15) * (1 + f / 1024);
}

/** Converts 8-bit sRGB `[0..255]` to linear light `[0..1]`. */
export function srgbByteToLinear(u8) {
  const s = Math.max(0, Math.min(255, u8)) / 255;
  return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
}

/** Converts linear light `[0..1]` to sRGB `[0..1]`. */
export function linearToSrgb01(lin) {
  const c = Math.max(0, Math.min(1, lin));
  return c <= 0.0031308 ? c * 12.92 : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;
}

/** Computes median of a finite numeric array. */
export function median(values) {
  const clean = values
    .filter((v) => typeof v === 'number' && Number.isFinite(v))
    .sort((a, b) => a - b);
  if (clean.length === 0) return Number.NaN;
  const mid = Math.floor(clean.length / 2);
  return clean.length % 2 === 1 ? clean[mid] : (clean[mid - 1] + clean[mid]) * 0.5;
}

/** Computes percentile `p` in `[0, 1]` of a finite numeric array. */
export function percentile(values, p) {
  const clean = values
    .filter((v) => typeof v === 'number' && Number.isFinite(v))
    .sort((a, b) => a - b);
  if (clean.length === 0) return Number.NaN;
  const idx = Math.max(0, Math.min(clean.length - 1, Math.floor(p * (clean.length - 1))));
  return clean[idx];
}

/**
 * Computes PSNR (dB), MSE, MAE, and mean relative energy bias (%) between two RGB float arrays
 * of length `width * height * 3` (signal peak `peakValue`, default `1.0`).
 */
export function computeRgbErrorMetrics(candRgb, refRgb, peakValue = 1.0) {
  const n = Math.min(candRgb.length, refRgb.length);
  if (n === 0) {
    return {
      mse: 0,
      rmse: 0,
      mae: 0,
      psnrDb: Number.POSITIVE_INFINITY,
      biasPct: 0,
      meanCand: 0,
      meanRef: 0,
    };
  }
  let sumSq = 0;
  let sumAbs = 0;
  let sumCand = 0;
  let sumRef = 0;
  for (let i = 0; i < n; i++) {
    const a = candRgb[i];
    const b = refRgb[i];
    const d = a - b;
    sumSq += d * d;
    sumAbs += Math.abs(d);
    sumCand += a;
    sumRef += b;
  }
  const mse = sumSq / n;
  const rmse = Math.sqrt(mse);
  const mae = sumAbs / n;
  const peakSq = peakValue * peakValue;
  const psnrDb = mse <= 1e-12 ? 120.0 : 10 * Math.log10(peakSq / mse);
  const meanCand = sumCand / n;
  const meanRef = sumRef / n;
  const biasPct = meanRef > 1e-6 ? ((meanCand - meanRef) / meanRef) * 100 : 0;
  return { mse, rmse, mae, psnrDb, biasPct, meanCand, meanRef };
}

/**
 * Computes Wang et al. (2004) windowed luminance SSIM over `[0, 1]` luma images using an 8x8
 * separable binomial Gaussian-like window (`C1 = 0.01^2`, `C2 = 0.03^2`).
 */
export function computeSsim(lumaA, lumaB, width, height) {
  const C1 = 0.01 * 0.01;
  const C2 = 0.03 * 0.03;
  const win = 8;
  const step = 4;
  if (width < win || height < win) return 1.0;

  const w1d = [1, 7, 21, 35, 35, 21, 7, 1];
  const wSum1d = 128;
  const w2d = new Float64Array(win * win);
  let wTotal = 0;
  for (let wy = 0; wy < win; wy++) {
    for (let wx = 0; wx < win; wx++) {
      const w = (w1d[wx] * w1d[wy]) / (wSum1d * wSum1d);
      w2d[wy * win + wx] = w;
      wTotal += w;
    }
  }

  let ssimSum = 0;
  let count = 0;
  for (let y = 0; y <= height - win; y += step) {
    for (let x = 0; x <= width - win; x += step) {
      let muA = 0;
      let muB = 0;
      for (let wy = 0; wy < win; wy++) {
        const row = (y + wy) * width + x;
        for (let wx = 0; wx < win; wx++) {
          const w = w2d[wy * win + wx];
          muA += w * lumaA[row + wx];
          muB += w * lumaB[row + wx];
        }
      }
      muA /= wTotal;
      muB /= wTotal;

      let varA = 0;
      let varB = 0;
      let covAB = 0;
      for (let wy = 0; wy < win; wy++) {
        const row = (y + wy) * width + x;
        for (let wx = 0; wx < win; wx++) {
          const w = w2d[wy * win + wx];
          const da = lumaA[row + wx] - muA;
          const db = lumaB[row + wx] - muB;
          varA += w * da * da;
          varB += w * db * db;
          covAB += w * da * db;
        }
      }
      varA = Math.max(0, varA / wTotal);
      varB = Math.max(0, varB / wTotal);
      covAB /= wTotal;

      const num = (2 * muA * muB + C1) * (2 * covAB + C2);
      const den = (muA * muA + muB * muB + C1) * (varA + varB + C2);
      ssimSum += num / Math.max(den, 1e-12);
      count++;
    }
  }
  return count > 0 ? ssimSum / count : 1.0;
}

/** In-place iterative Cooley-Tukey Radix-2 1D FFT (`N` must be a power of 2). */
function fft1dInPlace(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) {
      j ^= bit;
    }
    j ^= bit;
    if (i < j) {
      let tmp = re[i];
      re[i] = re[j];
      re[j] = tmp;
      tmp = im[i];
      im[i] = im[j];
      im[j] = tmp;
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const half = len >> 1;
    const ang = (-2 * Math.PI) / len;
    const wCos = Math.cos(ang);
    const wSin = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let uRe = 1;
      let uIm = 0;
      for (let j = 0; j < half; j++) {
        const a = i + j;
        const b = a + half;
        const vRe = re[b] * uRe - im[b] * uIm;
        const vIm = re[b] * uIm + im[b] * uRe;
        re[b] = re[a] - vRe;
        im[b] = im[a] - vIm;
        re[a] += vRe;
        im[a] += vIm;
        const nextRe = uRe * wCos - uIm * wSin;
        uIm = uRe * wSin + uIm * wCos;
        uRe = nextRe;
      }
    }
  }
}

/**
 * Computes exact 2D Residual Power Spectral Density (PSD) via separable 2D Radix-2 FFT
 * on a centered power-of-2 crop (`size x size`, default 256) of zero-mean `lumaCand - lumaRef`.
 * Integrates radial power into three spatial frequency bands (`cyc/px`, per 2612_36645v1 §5.3):
 *   - `low`:  `0 < f < 1/16` cyc/px (large blotches / low-freq bias)
 *   - `mid`:  `1/16 <= f < 1/4` cyc/px (blocky 2x2 / 4x4 correlation artifacts)
 *   - `high`: `f >= 1/4` cyc/px (blue-noise high-frequency dither, ideal residual band)
 */
export function compute2dResidualPsd(lumaCand, lumaRef, width, height, cropSize = 256) {
  let n = 1;
  const maxDim = Math.min(width, height, cropSize);
  while (n * 2 <= maxDim) n *= 2;
  const x0 = Math.floor((width - n) / 2);
  const y0 = Math.floor((height - n) / 2);

  const re = new Float64Array(n * n);
  const im = new Float64Array(n * n);
  let meanR = 0;
  for (let y = 0; y < n; y++) {
    const srcRow = (y0 + y) * width + x0;
    const dstRow = y * n;
    for (let x = 0; x < n; x++) {
      const r = lumaCand[srcRow + x] - lumaRef[srcRow + x];
      re[dstRow + x] = r;
      meanR += r;
    }
  }
  meanR /= n * n;
  for (let i = 0; i < n * n; i++) {
    re[i] -= meanR;
  }

  const rowRe = new Float64Array(n);
  const rowIm = new Float64Array(n);
  for (let y = 0; y < n; y++) {
    const off = y * n;
    rowRe.set(re.subarray(off, off + n));
    rowIm.fill(0);
    fft1dInPlace(rowRe, rowIm);
    re.set(rowRe, off);
    im.set(rowIm, off);
  }
  const colRe = new Float64Array(n);
  const colIm = new Float64Array(n);
  for (let x = 0; x < n; x++) {
    for (let y = 0; y < n; y++) {
      colRe[y] = re[y * n + x];
      colIm[y] = im[y * n + x];
    }
    fft1dInPlace(colRe, colIm);
    for (let y = 0; y < n; y++) {
      re[y * n + x] = colRe[y];
      im[y * n + x] = colIm[y];
    }
  }

  const invN4 = 1.0 / (n * n * n * n);
  let lowPower = 0;
  let midPower = 0;
  let highPower = 0;
  let totalPower = 0;
  for (let ky = 0; ky < n; ky++) {
    const fy = (ky <= n / 2 ? ky : ky - n) / n;
    for (let kx = 0; kx < n; kx++) {
      if (kx === 0 && ky === 0) continue;
      const fx = (kx <= n / 2 ? kx : kx - n) / n;
      const fr = Math.hypot(fx, fy);
      const idx = ky * n + kx;
      const p = (re[idx] * re[idx] + im[idx] * im[idx]) * invN4;
      totalPower += p;
      if (fr < 1 / 16) lowPower += p;
      else if (fr < 1 / 4) midPower += p;
      else highPower += p;
    }
  }

  const safeTot = Math.max(totalPower, 1e-18);
  return {
    cropSize: n,
    totalAcPower: totalPower,
    lowBandPower: lowPower,
    midBandPower: midPower,
    highBandPower: highPower,
    lowBandPct: (lowPower / safeTot) * 100,
    midBandPct: (midPower / safeTot) * 100,
    highBandPct: (highPower / safeTot) * 100,
  };
}

/**
 * Computes per-pixel temporal standard deviation across `T` stationary frames (`[0, 1]` luma).
 */
export function computeTemporalShimmer(framesLuma) {
  const T = framesLuma.length;
  if (T < 2) {
    return {
      frameCount: T,
      meanPixelStd01: 0,
      p95PixelStd01: 0,
      maxPixelStd01: 0,
      meanPixelStd255: 0,
      p95PixelStd255: 0,
      frameMeanStd01: 0,
    };
  }
  const pxCount = framesLuma[0].length;
  const meanPx = new Float64Array(pxCount);
  const frameMeans = new Float64Array(T);
  for (let t = 0; t < T; t++) {
    const f = framesLuma[t];
    let fSum = 0;
    for (let i = 0; i < pxCount; i++) {
      meanPx[i] += f[i];
      fSum += f[i];
    }
    frameMeans[t] = fSum / pxCount;
  }
  for (let i = 0; i < pxCount; i++) {
    meanPx[i] /= T;
  }

  const varPx = new Float64Array(pxCount);
  for (let t = 0; t < T; t++) {
    const f = framesLuma[t];
    for (let i = 0; i < pxCount; i++) {
      const d = f[i] - meanPx[i];
      varPx[i] += d * d;
    }
  }
  const stdPx = new Float64Array(pxCount);
  let stdSum = 0;
  let stdMax = 0;
  for (let i = 0; i < pxCount; i++) {
    const s = Math.sqrt(varPx[i] / (T - 1));
    stdPx[i] = s;
    stdSum += s;
    if (s > stdMax) stdMax = s;
  }
  const sortedStd = Array.from(stdPx).sort((a, b) => a - b);
  const p95 = sortedStd[Math.min(sortedStd.length - 1, Math.floor(0.95 * (sortedStd.length - 1)))];

  let fmMean = 0;
  for (let t = 0; t < T; t++) fmMean += frameMeans[t];
  fmMean /= T;
  let fmVar = 0;
  for (let t = 0; t < T; t++) {
    const d = frameMeans[t] - fmMean;
    fmVar += d * d;
  }
  const meanPixelStd01 = stdSum / pxCount;
  return {
    frameCount: T,
    meanPixelStd01,
    p95PixelStd01: p95,
    maxPixelStd01: stdMax,
    meanPixelStd255: meanPixelStd01 * 255,
    p95PixelStd255: p95 * 255,
    frameMeanStd01: Math.sqrt(fmVar / (T - 1)),
  };
}

/**
 * Computes stationary/dynamic temporal shimmer partitioned into high-contrast edge pixels
 * (`|L(x+1,y) - L(x-1,y)| + |L(x,y+1) - L(x,y-1)| >= edgeGradThreshold`) vs flat regions
 * so 1-2px silhouette / TAAU 0.75x shimmer is never diluted across flat surfaces.
 */
export function computeEdgeMaskedTemporalShimmer(
  framesLuma,
  width,
  height,
  edgeGradThreshold = 0.06,
) {
  const T = framesLuma.length;
  if (T < 2 || width < 3 || height < 3) {
    return {
      ...computeTemporalShimmer(framesLuma),
      edgePixelCount: 0,
      flatPixelCount: 0,
      edgeMeanPixelStd255: 0,
      edgeP95PixelStd255: 0,
      flatMeanPixelStd255: 0,
    };
  }
  const pxCount = width * height;
  const meanPx = new Float64Array(pxCount);
  const frameMeans = new Float64Array(T);
  for (let t = 0; t < T; t++) {
    const f = framesLuma[t];
    let fSum = 0;
    for (let i = 0; i < pxCount; i++) {
      meanPx[i] += f[i];
      fSum += f[i];
    }
    frameMeans[t] = fSum / pxCount;
  }
  for (let i = 0; i < pxCount; i++) meanPx[i] /= T;

  const varPx = new Float64Array(pxCount);
  for (let t = 0; t < T; t++) {
    const f = framesLuma[t];
    for (let i = 0; i < pxCount; i++) {
      const d = f[i] - meanPx[i];
      varPx[i] += d * d;
    }
  }

  const refLuma = framesLuma[0];
  const allStd = new Float64Array(pxCount);
  const edgeStds = [];
  let flatStdSum = 0;
  let flatCount = 0;
  let stdSum = 0;
  let stdMax = 0;

  for (let y = 0; y < height; y++) {
    const ym = y > 0 ? y - 1 : 0;
    const yp = y + 1 < height ? y + 1 : height - 1;
    for (let x = 0; x < width; x++) {
      const xm = x > 0 ? x - 1 : 0;
      const xp = x + 1 < width ? x + 1 : width - 1;
      const i = y * width + x;
      const s = Math.sqrt(varPx[i] / (T - 1));
      allStd[i] = s;
      stdSum += s;
      if (s > stdMax) stdMax = s;

      const grad =
        Math.abs(refLuma[y * width + xp] - refLuma[y * width + xm]) +
        Math.abs(refLuma[yp * width + x] - refLuma[ym * width + x]);
      if (grad >= edgeGradThreshold) {
        edgeStds.push(s);
      } else {
        flatStdSum += s;
        flatCount += 1;
      }
    }
  }

  const sortedAll = Array.from(allStd).sort((a, b) => a - b);
  const p95 = sortedAll[Math.min(sortedAll.length - 1, Math.floor(0.95 * (sortedAll.length - 1)))];
  edgeStds.sort((a, b) => a - b);
  const edgeMean =
    edgeStds.length > 0 ? edgeStds.reduce((a, b) => a + b, 0) / edgeStds.length : 0;
  const edgeP95 =
    edgeStds.length > 0
      ? edgeStds[Math.min(edgeStds.length - 1, Math.floor(0.95 * (edgeStds.length - 1)))]
      : 0;
  const flatMean = flatCount > 0 ? flatStdSum / flatCount : 0;

  let fmMean = 0;
  for (let t = 0; t < T; t++) fmMean += frameMeans[t];
  fmMean /= T;
  let fmVar = 0;
  for (let t = 0; t < T; t++) {
    const d = frameMeans[t] - fmMean;
    fmVar += d * d;
  }
  const meanPixelStd01 = stdSum / pxCount;
  return {
    frameCount: T,
    meanPixelStd01,
    p95PixelStd01: p95,
    maxPixelStd01: stdMax,
    meanPixelStd255: meanPixelStd01 * 255,
    p95PixelStd255: p95 * 255,
    frameMeanStd01: Math.sqrt(fmVar / (T - 1)),
    edgePixelCount: edgeStds.length,
    flatPixelCount: flatCount,
    edgeMeanPixelStd255: edgeMean * 255,
    edgeP95PixelStd255: edgeP95 * 255,
    flatMeanPixelStd255: flatMean * 255,
  };
}

/**
 * Attributes per-pass WebGPU `timestamp-query` timings into isolated pipeline buckets without
 * conflating `EngineOpaquePrePassNode` (`output`), `scenePass` (last `output`), `swapchain`,
 * `EngineHiZSsrNode` (`HiZSsr`), or Hi-Z compute passes (`computeGroup_*`).
 *
 * When hardware `timestamp-query` is unavailable or Metal-quantized (`totalPassMs <= 1e-6`),
 * falls back cleanly to finite `queue-sync-wall` (`queue.onSubmittedWorkDone()` + `wallFrames`)
 * without emitting `NaN`.
 */
export function summarizeGpuFrames(frames, options = {}) {
  const safeFrames = Array.isArray(frames) ? frames : [];
  const hasNonZeroGpuTimestamps = safeFrames.some(
    (f) => typeof f?.totalPassMs === 'number' && Number.isFinite(f.totalPassMs) && f.totalPassMs > 1e-6,
  );

  if (!hasNonZeroGpuTimestamps) {
    const syncSamples = (options.queueSyncMs ?? []).filter(
      (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0,
    );
    const wallSamples = (options.wallFrames ?? []).filter(
      (v) => typeof v === 'number' && Number.isFinite(v) && v > 0,
    );
    const frameWalls = safeFrames
      .map((f) => f?.wallMs)
      .filter((v) => typeof v === 'number' && Number.isFinite(v) && v > 0);
    const effectiveWalls = wallSamples.length > 0 ? wallSamples : frameWalls;
    const gpuEstSamples = syncSamples.length > 0 ? syncSamples : effectiveWalls;
    const medTotal = gpuEstSamples.length > 0 ? median(gpuEstSamples) : 0;
    const medWall = effectiveWalls.length > 0 ? median(effectiveWalls) : medTotal;
    const p95Total = gpuEstSamples.length > 0 ? percentile(gpuEstSamples, 0.95) : 0;
    return {
      frameCount: safeFrames.length > 0 ? safeFrames.length : gpuEstSamples.length,
      timingSource: 'queue-sync-wall',
      ssilvbTraceMs: 0,
      ssilvbTemporalMs: 0,
      ssilvbBlurHMs: 0,
      ssilvbBlurVMs: 0,
      ssilvbTotalMs: 0,
      legacyAoMs: 0,
      scenePassMs: 0,
      prePassMs: 0,
      hiZNearMs: 0,
      hiZFarCullMs: 0,
      prevHdrMs: 0,
      ssrMs: 0,
      taaMs: 0,
      swapchainMs: 0,
      totalPassMs: Number((Number.isFinite(medTotal) ? medTotal : 0).toFixed(4)),
      spanMs: Number((Number.isFinite(medTotal) ? medTotal : 0).toFixed(4)),
      wallMs: Number((Number.isFinite(medWall) ? medWall : 0).toFixed(4)),
      p95TotalPassMs: Number((Number.isFinite(p95Total) ? p95Total : 0).toFixed(4)),
      p95SsilvbTotalMs: 0,
    };
  }

  const buckets = {
    ssilvbTraceMs: [],
    ssilvbTemporalMs: [],
    ssilvbBlurHMs: [],
    ssilvbBlurVMs: [],
    ssilvbTotalMs: [],
    legacyAoMs: [],
    scenePassMs: [],
    prePassMs: [],
    hiZNearMs: [],
    hiZFarCullMs: [],
    prevHdrMs: [],
    ssrMs: [],
    taaMs: [],
    swapchainMs: [],
    totalPassMs: [],
    spanMs: [],
    wallMs: [],
  };

  const validFrames = safeFrames.filter(
    (f) => typeof f?.totalPassMs === 'number' && Number.isFinite(f.totalPassMs) && f.totalPassMs > 1e-6,
  );
  const externalWalls = (options.wallFrames ?? []).filter(
    (v) => typeof v === 'number' && Number.isFinite(v) && v > 0,
  );

  for (let frameIdx = 0; frameIdx < validFrames.length; frameIdx++) {
    const f = validFrames[frameIdx];
    const entries = f.entries ?? [];

    // Locate `output` depth+color render passes: earlier ones are PrePass (Pass 2a / 2b),
    // and the LAST one is always `scenePass`.
    const outputPassIndices = [];
    let firstPostPrePassIdx = entries.length;
    for (let i = 0; i < entries.length; i++) {
      const p = entries[i];
      const lbl = String(p.label ?? '');
      if (p.kind === 'render' && p.hasDepth && p.colorCount >= 1 && lbl === 'output') {
        outputPassIndices.push(i);
      }
      if (
        firstPostPrePassIdx === entries.length &&
        (lbl.includes('GtaoSsilvb / History') ||
          lbl.includes('GtaoSsilvb / Denoised') ||
          lbl.includes('GTAO') ||
          lbl.includes('DepthAwareAoBlur') ||
          lbl.includes('HiZSsr') ||
          lbl.includes('ContactShadows'))
      ) {
        firstPostPrePassIdx = i;
      }
    }
    const scenePassIdx =
      outputPassIndices.length > 0 ? outputPassIndices[outputPassIndices.length - 1] : -1;
    const prePassIndices =
      outputPassIndices.length > 1 ? outputPassIndices.slice(0, -1) : [];
    const lastPrePassIdx =
      prePassIndices.length > 0 ? prePassIndices[prePassIndices.length - 1] : -1;
    const hiZNearWindowEnd = Math.min(
      firstPostPrePassIdx,
      scenePassIdx >= 0 ? scenePassIdx : entries.length,
    );

    let rawTraceSeen = 0;
    let traceMs = 0;
    let tempMs = 0;
    let blurHMs = 0;
    let blurVMs = 0;
    let legacyAoMs = 0;
    let scenePassMs = 0;
    let prePassMs = 0;
    let hiZNearMs = 0;
    let hiZFarCullMs = 0;
    let prevHdrMs = 0;
    let ssrMs = 0;
    let taaMs = 0;
    let swapchainMs = 0;

    for (let i = 0; i < entries.length; i++) {
      const p = entries[i];
      const lbl = String(p.label ?? '');
      if (lbl.includes('GtaoSsilvb / RawTrace_BlurH')) {
        if (rawTraceSeen === 0) traceMs += p.durMs;
        else blurHMs += p.durMs;
        rawTraceSeen++;
      } else if (lbl.includes('GtaoSsilvb / History')) {
        tempMs += p.durMs;
      } else if (lbl.includes('GtaoSsilvb / Denoised')) {
        blurVMs += p.durMs;
      } else if (lbl.includes('GTAO') || lbl.includes('DepthAwareAoBlur')) {
        legacyAoMs += p.durMs;
      } else if (lbl.includes('HiZSsr') || lbl.includes('SSR')) {
        ssrMs += p.durMs;
      } else if (lbl.includes('PrevHdr')) {
        prevHdrMs += p.durMs;
      } else if (lbl.includes('Taa') || lbl.includes('TAA')) {
        taaMs += p.durMs;
      } else if (lbl === 'swapchain') {
        swapchainMs += p.durMs;
      } else if (i === scenePassIdx) {
        scenePassMs += p.durMs;
      } else if (
        prePassIndices.includes(i) ||
        lbl.includes('PrePass') ||
        (p.kind === 'render' && p.hasDepth && p.colorCount === 0 && !lbl.includes('Shadow'))
      ) {
        prePassMs += p.durMs;
      } else if (p.kind === 'compute') {
        if (lbl.includes('HiZNear')) {
          hiZNearMs += p.durMs;
        } else if (lbl.includes('HiZFar') || lbl.includes('HiZ')) {
          hiZFarCullMs += p.durMs;
        } else if (
          options.hiZOcclusionActive !== false &&
          prePassIndices.length >= 2 &&
          i > prePassIndices[0] &&
          i < prePassIndices[1]
        ) {
          hiZFarCullMs += p.durMs;
        } else if (
          options.hiZNearActive !== false &&
          (prePassIndices.length >= 2 || options.hiZNearActive === true) &&
          lastPrePassIdx >= 0 &&
          i > lastPrePassIdx &&
          i < hiZNearWindowEnd
        ) {
          hiZNearMs += p.durMs;
        }
      }
    }

    buckets.ssilvbTraceMs.push(traceMs);
    buckets.ssilvbTemporalMs.push(tempMs);
    buckets.ssilvbBlurHMs.push(blurHMs);
    buckets.ssilvbBlurVMs.push(blurVMs);
    buckets.ssilvbTotalMs.push(traceMs + tempMs + blurHMs + blurVMs);
    buckets.legacyAoMs.push(legacyAoMs);
    buckets.scenePassMs.push(scenePassMs);
    buckets.prePassMs.push(prePassMs);
    buckets.hiZNearMs.push(hiZNearMs);
    buckets.hiZFarCullMs.push(hiZFarCullMs);
    buckets.prevHdrMs.push(prevHdrMs);
    buckets.ssrMs.push(ssrMs);
    buckets.taaMs.push(taaMs);
    buckets.swapchainMs.push(swapchainMs);
    buckets.totalPassMs.push(f.totalPassMs);
    buckets.spanMs.push(f.spanMs);
    const fallbackWall =
      typeof f.wallMs === 'number' && Number.isFinite(f.wallMs) && f.wallMs > 0
        ? f.wallMs
        : (externalWalls[frameIdx] ?? 0);
    buckets.wallMs.push(fallbackWall);
  }

  const out = { frameCount: validFrames.length, timingSource: 'timestamp-query' };
  for (const [k, arr] of Object.entries(buckets)) {
    const m = median(arr);
    out[k] = Number((Number.isFinite(m) ? m : 0).toFixed(4));
  }
  if (out.wallMs === 0 && externalWalls.length > 0) {
    const mw = median(externalWalls);
    out.wallMs = Number((Number.isFinite(mw) ? mw : 0).toFixed(4));
  }
  const p95Tot = percentile(buckets.totalPassMs, 0.95);
  const p95Ssilvb = percentile(buckets.ssilvbTotalMs, 0.95);
  out.p95TotalPassMs = Number((Number.isFinite(p95Tot) ? p95Tot : 0).toFixed(4));
  out.p95SsilvbTotalMs = Number((Number.isFinite(p95Ssilvb) ? p95Ssilvb : 0).toFixed(4));
  return out;
}

// ---------------------------------------------------------------------------
// Server & CLI argument helpers
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const opts = {
    help: false,
    json: false,
    perfOnly: false,
    qualityOnly: false,
    runs: 3,
    frames: 96,
    warmup: 24,
    // 192 = lcm(64, 6, 4): exact full uniform cycle of uFrameIndex(&63), rotations(6), offsets(4)
    refFrames: 192,
    port: 0,
    url: null,
    out: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') opts.help = true;
    else if (a === '--json') opts.json = true;
    else if (a === '--perf-only') opts.perfOnly = true;
    else if (a === '--quality-only') opts.qualityOnly = true;
    else if (a === '--runs' && argv[i + 1]) opts.runs = Math.max(1, Number(argv[++i]));
    else if (a === '--frames' && argv[i + 1]) opts.frames = Math.max(16, Number(argv[++i]));
    else if (a === '--warmup' && argv[i + 1]) opts.warmup = Math.max(4, Number(argv[++i]));
    else if (a === '--ref-frames' && argv[i + 1]) opts.refFrames = Math.max(16, Number(argv[++i]));
    else if (a === '--port' && argv[i + 1]) opts.port = Number(argv[++i]);
    else if (a === '--url' && argv[i + 1]) opts.url = argv[++i];
    else if (a === '--out' && argv[i + 1]) opts.out = argv[++i];
  }
  return opts;
}

function findFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

async function waitForHttp(url, timeoutMs = 45_000, getDiag = () => '') {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  const diag = getDiag();
  throw new Error(
    `Timed out waiting for Vite server at ${url}${diag ? `\nServer output:\n${diag}` : ''}`,
  );
}

function startSandboxServer(port) {
  const viteBin = path.resolve(REPO_ROOT, 'node_modules/vite/bin/vite.js');
  const child = spawn(
    process.execPath,
    [viteBin, '--port', String(port), '--host', '127.0.0.1', '--strictPort'],
    {
      cwd: path.resolve(REPO_ROOT, 'apps/sandbox'),
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  let outputTail = '';
  child.stdout.on('data', (chunk) => {
    outputTail = (outputTail + chunk.toString()).slice(-2000);
  });
  child.stderr.on('data', (chunk) => {
    outputTail = (outputTail + chunk.toString()).slice(-2000);
  });
  return {
    child,
    getOutput: () => outputTail,
    stop: () => {
      if (!child.pid) return;
      if (process.platform === 'win32') {
        spawnSync('taskkill', ['/pid', String(child.pid), '/t', '/f'], { stdio: 'ignore' });
      } else {
        child.kill('SIGTERM');
      }
    },
  };
}

// ---------------------------------------------------------------------------
// In-page WebGPU Hardware Timestamp & Direct GPU Texture Readback Harness
// ---------------------------------------------------------------------------

function buildWebGpuProfilerInitScript() {
  return () => {
    const MAX_PASSES = 128;
    const RING_SIZE = 8;

    const prof = {
      adapterInfo: null,
      adapterProfile: null,
      hasTimestampQuery: false,
      timestampsQuantized: false,
      forceQueueSync: false,
      prevHdrFormat: null,
      taaFormat: null,
      device: null,
      slots: [],
      activeSlot: null,
      recording: false,
      targetFrames: 0,
      collectedFrames: [],
      pendingResolves: 0,
      pendingQueueSyncs: 0,
      queueSyncDurations: [],
      lastRafTime: 0,
      frameWallTimes: [],
      samplePassLog: null,
      swapchainFormat: 'bgra8unorm',
      lastSwapchainTex: null,
      ssilvbDenoisedTex: null,
      swapchainFrameCount: 0,
      activeCaptureTask: null,
      captureInFlight: false,
      captureReadBuf: null,
      captureReadBufSize: 0,
    };
    window.__GPU_PROF__ = prof;

    function decodeF16(h) {
      const s = (h & 0x8000) !== 0 ? -1 : 1;
      const e = (h >>> 10) & 0x1f;
      const f = h & 0x03ff;
      if (e === 0) return f === 0 ? 0 : s * Math.pow(2, -14) * (f / 1024);
      if (e === 31) return 0;
      return s * Math.pow(2, e - 15) * (1 + f / 1024);
    }

    function srgbByteToLin(u8) {
      const s = u8 / 255;
      return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
    }

    function linToSrgb01(lin) {
      const c = Math.max(0, Math.min(1, lin));
      return c <= 0.0031308 ? c * 12.92 : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;
    }

    // 1. Intercept requestDevice to request 'timestamp-query' & record full adapter/device profile
    if (typeof GPUAdapter !== 'undefined' && GPUAdapter.prototype.requestDevice) {
      const origRequestDevice = GPUAdapter.prototype.requestDevice;
      GPUAdapter.prototype.requestDevice = async function patchedRequestDevice(desc) {
        const snapLimits = (lim) => {
          if (!lim) return null;
          return {
            maxSampledTexturesPerShaderStage: lim.maxSampledTexturesPerShaderStage ?? null,
            maxStorageTexturesPerShaderStage: lim.maxStorageTexturesPerShaderStage ?? null,
            maxUniformBuffersPerShaderStage: lim.maxUniformBuffersPerShaderStage ?? null,
            maxStorageBuffersPerShaderStage: lim.maxStorageBuffersPerShaderStage ?? null,
            maxColorAttachments: lim.maxColorAttachments ?? null,
            maxColorAttachmentBytesPerSample: lim.maxColorAttachmentBytesPerSample ?? null,
            maxComputeWorkgroupSizeX: lim.maxComputeWorkgroupSizeX ?? null,
            maxComputeInvocationsPerWorkgroup: lim.maxComputeInvocationsPerWorkgroup ?? null,
            maxTextureDimension2D: lim.maxTextureDimension2D ?? null,
            maxBufferSize: lim.maxBufferSize ?? null,
          };
        };
        try {
          if (this.info) {
            prof.adapterInfo = {
              vendor: this.info.vendor ?? '',
              architecture: this.info.architecture ?? '',
              device: this.info.device ?? '',
              description: this.info.description ?? '',
            };
          }
        } catch {
          // ignore
        }
        const supportsTs = Boolean(this.features && this.features.has('timestamp-query'));
        prof.hasTimestampQuery = supportsTs;
        let nextDesc = desc;
        if (supportsTs) {
          const req = Array.from(desc?.requiredFeatures ?? []);
          if (!req.includes('timestamp-query')) req.push('timestamp-query');
          nextDesc = { ...(desc ?? {}), requiredFeatures: req };
        }
        const dev = await origRequestDevice.call(this, nextDesc);
        try {
          prof.adapterProfile = {
            ...(prof.adapterInfo ?? { vendor: '', architecture: '', device: '', description: '' }),
            isFallbackAdapter: Boolean(this.isFallbackAdapter ?? this.info?.isFallbackAdapter),
            compatibilityMode: Boolean(
              desc?.featureLevel === 'compatibility' ||
                this.info?.isCompatibilityMode ||
                dev?.adapterInfo?.isCompatibilityMode,
            ),
            features: Array.from(dev.features ?? this.features ?? []).sort(),
            limits: snapLimits(dev.limits ?? this.limits),
            adapterLimits: snapLimits(this.limits),
          };
        } catch {
          // ignore
        }
        if (!prof.device) {
          prof.device = dev;
          if (supportsTs && dev.features.has('timestamp-query')) {
            for (let i = 0; i < RING_SIZE; i++) {
              prof.slots.push({
                id: i,
                state: 'free',
                querySet: dev.createQuerySet({ type: 'timestamp', count: MAX_PASSES * 2 }),
                resolveBuf: dev.createBuffer({
                  size: MAX_PASSES * 2 * 8,
                  usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC,
                }),
                readBuf: dev.createBuffer({
                  size: MAX_PASSES * 2 * 8,
                  usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
                }),
                passes: [],
                wallMs: 0,
              });
            }
          }
        }
        return dev;
      };
    }

    // 2. Tag GPUTextures & GPUTextureViews with Three.js labels & capture RT formats
    if (typeof GPUDevice !== 'undefined' && GPUDevice.prototype.createTexture) {
      const origCreateTex = GPUDevice.prototype.createTexture;
      GPUDevice.prototype.createTexture = function patchedCreateTexture(desc) {
        const lbl = String(desc?.label ?? '');
        const isSsilvbDenoised = lbl.includes('GtaoSsilvb / Denoised');
        const nextDesc = isSsilvbDenoised
          ? { ...(desc ?? {}), usage: (desc?.usage ?? 0) | GPUTextureUsage.COPY_SRC }
          : desc;
        const tex = origCreateTex.call(this, nextDesc);
        tex.__profLabel = lbl;
        const sz = nextDesc?.size;
        if (Array.isArray(sz)) {
          tex.__profW = sz[0] ?? 0;
          tex.__profH = sz[1] ?? 0;
        } else if (sz && typeof sz === 'object') {
          tex.__profW = sz.width ?? 0;
          tex.__profH = sz.height ?? 0;
        }
        tex.__profFormat = nextDesc?.format ?? '';
        if (lbl.includes('PrevHdrPyramid / Mip 0') && tex.__profW > 1) {
          prof.prevHdrFormat = tex.__profFormat;
        }
        if ((lbl.includes('EngineTAA / History') || lbl.includes('EngineTAAU')) && tex.__profW > 1) {
          prof.taaFormat = tex.__profFormat;
        }
        if (isSsilvbDenoised && tex.__profW > 1 && tex.__profH > 1) {
          prof.ssilvbDenoisedTex = tex;
        }
        return tex;
      };
    }
    if (typeof GPUTexture !== 'undefined' && GPUTexture.prototype.createView) {
      const origCreateView = GPUTexture.prototype.createView;
      GPUTexture.prototype.createView = function patchedCreateView(desc) {
        const view = origCreateView.call(this, desc);
        const descLbl = desc?.label && !desc.label.startsWith('colorAttachment_') ? desc.label : '';
        view.__profLabel = this.__profLabel || descLbl || desc?.label || '';
        view.__profW = this.__profW || 0;
        view.__profH = this.__profH || 0;
        view.__profFormat = this.__profFormat || '';
        view.__isSwapchain = Boolean(this.__isSwapchain);
        return view;
      };
    }
    if (typeof GPUCanvasContext !== 'undefined') {
      if (GPUCanvasContext.prototype.configure) {
        const origConfigure = GPUCanvasContext.prototype.configure;
        GPUCanvasContext.prototype.configure = function patchedConfigure(cfg) {
          const nextUsage =
            (cfg?.usage ?? GPUTextureUsage.RENDER_ATTACHMENT) | GPUTextureUsage.COPY_SRC;
          if (cfg?.format) prof.swapchainFormat = cfg.format;
          return origConfigure.call(this, { ...(cfg ?? {}), usage: nextUsage });
        };
      }
      if (GPUCanvasContext.prototype.getCurrentTexture) {
        const origGetCur = GPUCanvasContext.prototype.getCurrentTexture;
        GPUCanvasContext.prototype.getCurrentTexture = function patchedGetCurrentTexture() {
          const tex = origGetCur.call(this);
          tex.__isSwapchain = true;
          tex.__profLabel = 'swapchain';
          tex.__profW = this.canvas?.width ?? 0;
          tex.__profH = this.canvas?.height ?? 0;
          prof.lastSwapchainTex = tex;
          return tex;
        };
      }
    }

    // 3. Inject timestampWrites into render/compute passes while recording & track swapchain encoders
    if (typeof GPUCommandEncoder !== 'undefined') {
      const origBeginRender = GPUCommandEncoder.prototype.beginRenderPass;
      GPUCommandEncoder.prototype.beginRenderPass = function patchedBeginRenderPass(desc) {
        const colorAtts = Array.isArray(desc.colorAttachments) ? desc.colorAttachments : [];
        if (colorAtts.some((a) => a?.view?.__isSwapchain)) {
          this.__encodesSwapchain = true;
        }
        const slot = prof.activeSlot;
        if (slot && !desc.timestampWrites && slot.passes.length < MAX_PASSES) {
          const idx = slot.passes.length;
          const firstView = colorAtts[0]?.view ?? desc.depthStencilAttachment?.view ?? null;
          const label =
            desc.label ||
            firstView?.__profLabel ||
            (desc.depthStencilAttachment?.view?.__profLabel
              ? `depth:${desc.depthStencilAttachment.view.__profLabel}`
              : 'unnamed');
          slot.passes.push({
            kind: 'render',
            label,
            colorCount: colorAtts.length,
            hasDepth: Boolean(desc.depthStencilAttachment),
            w: firstView?.__profW ?? 0,
            h: firstView?.__profH ?? 0,
            fmt: firstView?.__profFormat ?? '',
          });
          const wrapped = {
            ...desc,
            timestampWrites: {
              querySet: slot.querySet,
              beginningOfPassWriteIndex: idx * 2,
              endOfPassWriteIndex: idx * 2 + 1,
            },
          };
          return origBeginRender.call(this, wrapped);
        }
        return origBeginRender.call(this, desc);
      };

      const origBeginCompute = GPUCommandEncoder.prototype.beginComputePass;
      GPUCommandEncoder.prototype.beginComputePass = function patchedBeginComputePass(desc) {
        const slot = prof.activeSlot;
        if (slot && !desc?.timestampWrites && slot.passes.length < MAX_PASSES) {
          const idx = slot.passes.length;
          slot.passes.push({
            kind: 'compute',
            label: desc?.label || 'compute',
            colorCount: 0,
            hasDepth: false,
            w: 0,
            h: 0,
            fmt: '',
          });
          const wrapped = {
            ...(desc ?? {}),
            timestampWrites: {
              querySet: slot.querySet,
              beginningOfPassWriteIndex: idx * 2,
              endOfPassWriteIndex: idx * 2 + 1,
            },
          };
          return origBeginCompute.call(this, wrapped);
        }
        return origBeginCompute.call(this, desc);
      };

      const origFinish = GPUCommandEncoder.prototype.finish;
      GPUCommandEncoder.prototype.finish = function patchedFinish(desc) {
        const cmdBuf = origFinish.call(this, desc);
        if (this.__encodesSwapchain) {
          cmdBuf.__encodesSwapchain = true;
        }
        return cmdBuf;
      };
    }

    // 4. Bit-exact GPU copyTextureToBuffer readback (swapchain RGBA8/BGRA8 OR SSILVB Denoised RGBA16F)
    let origQueueSubmitRef = null;

    function triggerTextureCopyReadback(queue) {
      const task = prof.activeCaptureTask;
      const dev = prof.device;
      if (!task || !dev || prof.captureInFlight) return;

      const isFloat16 = task.source === 'ssilvb-denoised';
      const tex = isFloat16 ? prof.ssilvbDenoisedTex : prof.lastSwapchainTex;
      if (!tex) return;

      const texW = tex.width;
      const texH = tex.height;
      const w = Math.min(task.w, texW);
      const h = Math.min(task.h, texH);
      const x = task.x < 0 ? Math.floor((texW - w) / 2) : task.x;
      const y = task.y < 0 ? Math.floor((texH - h) / 2) : task.y;
      if (w <= 0 || h <= 0 || texW < x + w || texH < y + h) return;

      const bpp = isFloat16 ? 8 : 4;
      const bytesPerRow = Math.ceil((w * bpp) / 256) * 256;
      const totalBytes = bytesPerRow * h;
      if (!prof.captureReadBuf || prof.captureReadBufSize < totalBytes) {
        prof.captureReadBuf?.destroy?.();
        prof.captureReadBuf = dev.createBuffer({
          size: totalBytes,
          usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
        });
        prof.captureReadBufSize = totalBytes;
      }

      prof.captureInFlight = true;
      const enc = dev.createCommandEncoder({
        label: isFloat16 ? 'BenchSsilvbDenoisedReadback' : 'BenchSwapchainReadback',
      });
      enc.copyTextureToBuffer(
        { texture: tex, origin: { x, y, z: 0 } },
        { buffer: prof.captureReadBuf, bytesPerRow, rowsPerImage: h },
        { width: w, height: h, depthOrArrayLayers: 1 },
      );
      origQueueSubmitRef.call(queue, [enc.finish()]);

      const readBuf = prof.captureReadBuf;
      const isBgra = !isFloat16 && String(prof.swapchainFormat || '').startsWith('bgra');
      readBuf
        .mapAsync(GPUMapMode.READ, 0, totalBytes)
        .then(() => {
          const mapped = readBuf.getMappedRange(0, totalBytes);
          let payload;
          if (isFloat16) {
            const srcU16 = new Uint16Array(mapped);
            const rowU16Stride = bytesPerRow >>> 1;
            const f32 = new Float32Array(w * h * 4);
            for (let row = 0; row < h; row++) {
              const srcRow = row * rowU16Stride;
              const dstRow = row * w * 4;
              for (let col = 0; col < w; col++) {
                const si = srcRow + col * 4;
                const di = dstRow + col * 4;
                f32[di] = Math.max(0, decodeF16(srcU16[si]));
                f32[di + 1] = Math.max(0, decodeF16(srcU16[si + 1]));
                f32[di + 2] = Math.max(0, decodeF16(srcU16[si + 2]));
                f32[di + 3] = Math.max(0, Math.min(1, decodeF16(srcU16[si + 3])));
              }
            }
            payload = f32;
          } else {
            const src = new Uint8Array(mapped);
            const rgba = new Uint8Array(w * h * 4);
            for (let row = 0; row < h; row++) {
              const srcOff = row * bytesPerRow;
              const dstOff = row * w * 4;
              if (isBgra) {
                for (let col = 0; col < w; col++) {
                  const si = srcOff + col * 4;
                  const di = dstOff + col * 4;
                  rgba[di] = src[si + 2];
                  rgba[di + 1] = src[si + 1];
                  rgba[di + 2] = src[si];
                  rgba[di + 3] = src[si + 3];
                }
              } else {
                rgba.set(src.subarray(srcOff, srcOff + w * 4), dstOff);
              }
            }
            payload = rgba;
          }
          readBuf.unmap();
          prof.captureInFlight = false;
          if (prof.activeCaptureTask === task) {
            const done = task.onFrame(payload, w, h);
            if (done) {
              prof.activeCaptureTask = null;
            }
          }
        })
        .catch((err) => {
          try {
            readBuf.unmap();
          } catch {
            // ignore
          }
          prof.captureInFlight = false;
          if (prof.activeCaptureTask === task) {
            prof.activeCaptureTask = null;
            task.onError?.(err);
          }
        });
    }

    if (typeof GPUQueue !== 'undefined' && GPUQueue.prototype.submit) {
      const origSubmit = GPUQueue.prototype.submit;
      origQueueSubmitRef = origSubmit;
      GPUQueue.prototype.submit = function patchedSubmit(cmdBufs) {
        const res = origSubmit.call(this, cmdBufs);
        const touchedSwapchain =
          Array.isArray(cmdBufs) && cmdBufs.some((cb) => cb && cb.__encodesSwapchain);
        if (touchedSwapchain) {
          prof.swapchainFrameCount += 1;
          if (
            prof.recording &&
            (!prof.hasTimestampQuery || prof.timestampsQuantized || prof.forceQueueSync) &&
            typeof this.onSubmittedWorkDone === 'function'
          ) {
            const syncT0 = performance.now();
            prof.pendingQueueSyncs += 1;
            this.onSubmittedWorkDone()
              .then(() => {
                const dt = performance.now() - syncT0;
                if (Number.isFinite(dt) && dt >= 0) {
                  prof.queueSyncDurations.push(dt);
                }
              })
              .catch(() => {})
              .finally(() => {
                prof.pendingQueueSyncs = Math.max(0, prof.pendingQueueSyncs - 1);
              });
          }
          if (prof.activeCaptureTask && !prof.captureInFlight) {
            triggerTextureCopyReadback(this);
          }
        }
        return res;
      };
    }

    // 5. QuerySet async ring resolver
    function resolveSlot(slot) {
      const dev = prof.device;
      const count = slot.passes.length;
      if (!dev || count === 0) {
        slot.state = 'free';
        slot.passes = [];
        return;
      }
      slot.state = 'resolving';
      prof.pendingResolves += 1;
      const enc = dev.createCommandEncoder({ label: 'BenchTimestampResolve' });
      enc.resolveQuerySet(slot.querySet, 0, count * 2, slot.resolveBuf, 0);
      enc.copyBufferToBuffer(slot.resolveBuf, 0, slot.readBuf, 0, count * 2 * 8);
      dev.queue.submit([enc.finish()]);
      const passesSnapshot = slot.passes.slice();
      const wallMs = slot.wallMs;
      slot.passes = [];

      slot.readBuf
        .mapAsync(GPUMapMode.READ, 0, count * 2 * 8)
        .then(() => {
          const u64 = new BigUint64Array(slot.readBuf.getMappedRange(0, count * 2 * 8));
          let totalPassMs = 0;
          let minStart = 0n;
          let maxEnd = 0n;
          const entries = [];
          for (let i = 0; i < count; i++) {
            const t0 = u64[i * 2];
            const t1 = u64[i * 2 + 1];
            const durMs = t1 >= t0 ? Number(t1 - t0) / 1e6 : 0;
            if (i === 0 || t0 < minStart) minStart = t0;
            if (i === 0 || t1 > maxEnd) maxEnd = t1;
            totalPassMs += durMs;
            entries.push({ ...passesSnapshot[i], durMs });
          }
          const spanMs = maxEnd >= minStart ? Number(maxEnd - minStart) / 1e6 : totalPassMs;
          slot.readBuf.unmap();
          slot.state = 'free';
          prof.pendingResolves -= 1;
          if (count > 0 && totalPassMs <= 1e-6) {
            prof.timestampsQuantized = true;
          }
          if (!prof.samplePassLog && entries.length > 0) {
            prof.samplePassLog = entries;
          }
          prof.collectedFrames.push({ wallMs, totalPassMs, spanMs, entries });
        })
        .catch(() => {
          try {
            slot.readBuf.unmap();
          } catch {
            // ignore
          }
          slot.state = 'free';
          prof.pendingResolves -= 1;
        });
    }

    function rafTick(now) {
      const dt = prof.lastRafTime > 0 ? now - prof.lastRafTime : 0;
      prof.lastRafTime = now;

      if (prof.activeSlot) {
        prof.activeSlot.wallMs = dt;
        const closing = prof.activeSlot;
        prof.activeSlot = null;
        resolveSlot(closing);
      }

      if (prof.recording) {
        if (dt > 0 && dt < 500) {
          prof.frameWallTimes.push(dt);
        }
        if (prof.frameWallTimes.length >= prof.targetFrames) {
          prof.recording = false;
        } else if (prof.hasTimestampQuery && prof.slots.length > 0) {
          const freeSlot = prof.slots.find((s) => s.state === 'free');
          if (freeSlot) {
            freeSlot.state = 'recording';
            freeSlot.passes = [];
            freeSlot.wallMs = 0;
            prof.activeSlot = freeSlot;
          }
        }
      }

      window.requestAnimationFrame(rafTick);
    }
    window.requestAnimationFrame(rafTick);

    function uint8ToBase64(u8) {
      const chunk = 0x8000;
      let bin = '';
      for (let i = 0; i < u8.length; i += chunk) {
        bin += String.fromCharCode.apply(null, u8.subarray(i, i + chunk));
      }
      return btoa(bin);
    }

    window.__GPU_PROF_CTRL__ = {
      setForceQueueSync(enabled) {
        prof.forceQueueSync = Boolean(enabled);
      },
      startRecording(frameCount, clearSampleLog = false) {
        prof.collectedFrames = [];
        prof.frameWallTimes = [];
        prof.queueSyncDurations = [];
        if (clearSampleLog) prof.samplePassLog = null;
        prof.targetFrames = frameCount;
        prof.recording = true;
      },
      async waitRecordingDone(timeoutMs = 20_000) {
        const start = performance.now();
        while (
          prof.recording ||
          prof.activeSlot !== null ||
          prof.pendingResolves > 0 ||
          prof.pendingQueueSyncs > 0
        ) {
          if (performance.now() - start > timeoutMs) {
            prof.recording = false;
            prof.activeSlot = null;
            break;
          }
          await new Promise((r) => setTimeout(r, 12));
        }
        return {
          adapterInfo: prof.adapterInfo,
          adapterProfile: prof.adapterProfile,
          hasTimestampQuery: prof.hasTimestampQuery,
          timestampsQuantized: prof.timestampsQuantized,
          prevHdrFormat: prof.prevHdrFormat,
          taaFormat: prof.taaFormat,
          wallFrames: prof.frameWallTimes.slice(),
          queueSyncMs: prof.queueSyncDurations.slice(),
          gpuFrames: prof.collectedFrames.slice(),
          samplePassLog: prof.samplePassLog,
        };
      },
      getSsilvbDenoisedSize() {
        const t = prof.ssilvbDenoisedTex;
        return t ? { width: t.width, height: t.height } : null;
      },
      /** Captures 1 freshly-submitted WebGPU swapchain crop as base64 RGBA8. */
      captureSingleCropBase64(x, y, w, h) {
        return new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            prof.activeCaptureTask = null;
            reject(new Error('Timed out waiting for swapchain frame capture'));
          }, 10_000);
          prof.activeCaptureTask = {
            source: 'swapchain',
            x,
            y,
            w,
            h,
            onError(err) {
              clearTimeout(timer);
              reject(err);
            },
            onFrame(rgba) {
              clearTimeout(timer);
              resolve(uint8ToBase64(new Uint8Array(rgba.buffer, rgba.byteOffset, rgba.byteLength)));
              return true;
            },
          };
        });
      },
      /** Captures 1 freshly-submitted direct linear HDR `GtaoSsilvb / Denoised (RGBA16F)` crop as base64 Float32 RGBA. */
      captureSsilvbDenoisedBase64(w, h) {
        return new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            prof.activeCaptureTask = null;
            reject(new Error('Timed out waiting for SSILVB Denoised RGBA16F capture'));
          }, 10_000);
          prof.activeCaptureTask = {
            source: 'ssilvb-denoised',
            x: -1,
            y: -1,
            w,
            h,
            onError(err) {
              clearTimeout(timer);
              reject(err);
            },
            onFrame(f32) {
              clearTimeout(timer);
              resolve(uint8ToBase64(new Uint8Array(f32.buffer, f32.byteOffset, f32.byteLength)));
              return true;
            },
          };
        });
      },
      /** Accumulates `frameCount` consecutive linear HDR `GtaoSsilvb / Denoised (RGBA16F)` frames in Float64 RGBA. */
      accumulateSsilvbDenoisedRefBase64(w, h, frameCount) {
        return new Promise((resolve, reject) => {
          const pxCount = w * h;
          const acc = new Float64Array(pxCount * 4);
          let count = 0;
          const timer = setTimeout(() => {
            prof.activeCaptureTask = null;
            reject(new Error(`Timed out accumulating SSILVB RGBA16F ref (${count}/${frameCount})`));
          }, 60_000);
          prof.activeCaptureTask = {
            source: 'ssilvb-denoised',
            x: -1,
            y: -1,
            w,
            h,
            onError(err) {
              clearTimeout(timer);
              reject(err);
            },
            onFrame(f32) {
              for (let i = 0; i < acc.length; i++) {
                acc[i] += f32[i];
              }
              count++;
              if (count >= frameCount) {
                clearTimeout(timer);
                const out = new Float32Array(acc.length);
                const inv = 1 / frameCount;
                for (let i = 0; i < out.length; i++) out[i] = acc[i] * inv;
                resolve(uint8ToBase64(new Uint8Array(out.buffer)));
                return true;
              }
              return false;
            },
          };
        });
      },
      /** Measures 64-frame per-pixel stationary shimmer on direct linear HDR `GtaoSsilvb / Denoised (RGBA16F)` (in sRGB-mapped luma for direct 8-bit perceptual comparison). */
      measureSsilvbDenoisedShimmer(w, h, frameCount) {
        return new Promise((resolve, reject) => {
          const pxCount = w * h;
          const mean = new Float64Array(pxCount);
          const m2 = new Float64Array(pxCount);
          const frameMeans = new Float64Array(frameCount);
          let n = 0;
          const timer = setTimeout(() => {
            prof.activeCaptureTask = null;
            reject(new Error(`Timed out measuring SSILVB RGBA16F shimmer (${n}/${frameCount})`));
          }, 30_000);
          prof.activeCaptureTask = {
            source: 'ssilvb-denoised',
            x: -1,
            y: -1,
            w,
            h,
            onError(err) {
              clearTimeout(timer);
              reject(err);
            },
            onFrame(f32) {
              n++;
              let fSum = 0;
              for (let i = 0; i < pxCount; i++) {
                const sr = linToSrgb01(f32[i * 4]);
                const sg = linToSrgb01(f32[i * 4 + 1]);
                const sb = linToSrgb01(f32[i * 4 + 2]);
                const l = 0.2126 * sr + 0.7152 * sg + 0.0722 * sb;
                fSum += l;
                const d = l - mean[i];
                mean[i] += d / n;
                m2[i] += d * (l - mean[i]);
              }
              frameMeans[n - 1] = fSum / pxCount;
              if (n >= frameCount) {
                clearTimeout(timer);
                const stdArr = new Float64Array(pxCount);
                let stdSum = 0;
                let stdMax = 0;
                for (let i = 0; i < pxCount; i++) {
                  const s = Math.sqrt(m2[i] / Math.max(1, n - 1));
                  stdArr[i] = s;
                  stdSum += s;
                  if (s > stdMax) stdMax = s;
                }
                const sorted = Array.from(stdArr).sort((a, b) => a - b);
                const p95 =
                  sorted[Math.min(sorted.length - 1, Math.floor(0.95 * (sorted.length - 1)))];
                let fmMean = 0;
                for (let t = 0; t < n; t++) fmMean += frameMeans[t];
                fmMean /= n;
                let fmVar = 0;
                for (let t = 0; t < n; t++) {
                  const d = frameMeans[t] - fmMean;
                  fmVar += d * d;
                }
                const meanPixelStd01 = stdSum / pxCount;
                resolve({
                  frameCount: n,
                  meanFrameLuma01: fmMean,
                  meanPixelStd01,
                  p95PixelStd01: p95,
                  maxPixelStd01: stdMax,
                  meanPixelStd255: meanPixelStd01 * 255,
                  p95PixelStd255: p95 * 255,
                  frameMeanStd01: Math.sqrt(fmVar / Math.max(1, n - 1)),
                });
                return true;
              }
              return false;
            },
          };
        });
      },
      /** Accumulates `frameCount` consecutive swapchain frames in linear Float64 RGB in-page. */
      accumulateLinearRefBase64(x, y, w, h, frameCount) {
        return new Promise((resolve, reject) => {
          const pxCount = w * h;
          const acc = new Float64Array(pxCount * 3);
          let count = 0;
          const timer = setTimeout(() => {
            prof.activeCaptureTask = null;
            reject(new Error(`Timed out accumulating reference (${count}/${frameCount})`));
          }, 60_000);
          prof.activeCaptureTask = {
            source: 'swapchain',
            x,
            y,
            w,
            h,
            onError(err) {
              clearTimeout(timer);
              reject(err);
            },
            onFrame(rgba) {
              for (let i = 0; i < pxCount; i++) {
                acc[i * 3] += srgbByteToLin(rgba[i * 4]);
                acc[i * 3 + 1] += srgbByteToLin(rgba[i * 4 + 1]);
                acc[i * 3 + 2] += srgbByteToLin(rgba[i * 4 + 2]);
              }
              count++;
              if (count >= frameCount) {
                clearTimeout(timer);
                const f32 = new Float32Array(pxCount * 3);
                const inv = 1 / frameCount;
                for (let i = 0; i < f32.length; i++) f32[i] = acc[i] * inv;
                resolve(uint8ToBase64(new Uint8Array(f32.buffer)));
                return true;
              }
              return false;
            },
          };
        });
      },
      /** Computes exact 64-frame per-pixel stationary shimmer std-dev in-page (Welford online variance). */
      measureStationaryShimmer(x, y, w, h, frameCount) {
        return new Promise((resolve, reject) => {
          const pxCount = w * h;
          const mean = new Float64Array(pxCount);
          const m2 = new Float64Array(pxCount);
          const frameMeans = new Float64Array(frameCount);
          let n = 0;
          const timer = setTimeout(() => {
            prof.activeCaptureTask = null;
            reject(new Error(`Timed out measuring shimmer (${n}/${frameCount})`));
          }, 30_000);
          prof.activeCaptureTask = {
            source: 'swapchain',
            x,
            y,
            w,
            h,
            onError(err) {
              clearTimeout(timer);
              reject(err);
            },
            onFrame(rgba) {
              n++;
              let fSum = 0;
              for (let i = 0; i < pxCount; i++) {
                const l =
                  (0.2126 * rgba[i * 4] + 0.7152 * rgba[i * 4 + 1] + 0.0722 * rgba[i * 4 + 2]) /
                  255;
                fSum += l;
                const d = l - mean[i];
                mean[i] += d / n;
                m2[i] += d * (l - mean[i]);
              }
              frameMeans[n - 1] = fSum / pxCount;
              if (n >= frameCount) {
                clearTimeout(timer);
                const stdArr = new Float64Array(pxCount);
                let stdSum = 0;
                let stdMax = 0;
                for (let i = 0; i < pxCount; i++) {
                  const s = Math.sqrt(m2[i] / Math.max(1, n - 1));
                  stdArr[i] = s;
                  stdSum += s;
                  if (s > stdMax) stdMax = s;
                }
                const sorted = Array.from(stdArr).sort((a, b) => a - b);
                const p95 =
                  sorted[Math.min(sorted.length - 1, Math.floor(0.95 * (sorted.length - 1)))];
                let fmMean = 0;
                for (let t = 0; t < n; t++) fmMean += frameMeans[t];
                fmMean /= n;
                let fmVar = 0;
                for (let t = 0; t < n; t++) {
                  const d = frameMeans[t] - fmMean;
                  fmVar += d * d;
                }
                const meanPixelStd01 = stdSum / pxCount;
                resolve({
                  frameCount: n,
                  meanFrameLuma01: fmMean,
                  meanPixelStd01,
                  p95PixelStd01: p95,
                  maxPixelStd01: stdMax,
                  meanPixelStd255: meanPixelStd01 * 255,
                  p95PixelStd255: p95 * 255,
                  frameMeanStd01: Math.sqrt(fmVar / Math.max(1, n - 1)),
                });
                return true;
              }
              return false;
            },
          };
        });
      },
      /** Edge-masked 64-frame temporal shimmer on swapchain (`edgeGradThreshold = 0.06` Sobel contrast). */
      measureEdgeMaskedShimmer(x, y, w, h, frameCount, edgeGradThreshold = 0.06) {
        return new Promise((resolve, reject) => {
          const pxCount = w * h;
          const mean = new Float64Array(pxCount);
          const m2 = new Float64Array(pxCount);
          const frameMeans = new Float64Array(frameCount);
          let refLuma = null;
          let n = 0;
          const timer = setTimeout(() => {
            prof.activeCaptureTask = null;
            reject(new Error(`Timed out measuring edge-masked shimmer (${n}/${frameCount})`));
          }, 30_000);
          prof.activeCaptureTask = {
            source: 'swapchain',
            x,
            y,
            w,
            h,
            onError(err) {
              clearTimeout(timer);
              reject(err);
            },
            onFrame(rgba) {
              n++;
              const cur = n === 1 ? new Float64Array(pxCount) : null;
              let fSum = 0;
              for (let i = 0; i < pxCount; i++) {
                const l =
                  (0.2126 * rgba[i * 4] + 0.7152 * rgba[i * 4 + 1] + 0.0722 * rgba[i * 4 + 2]) /
                  255;
                if (cur) cur[i] = l;
                fSum += l;
                const d = l - mean[i];
                mean[i] += d / n;
                m2[i] += d * (l - mean[i]);
              }
              if (cur) refLuma = cur;
              frameMeans[n - 1] = fSum / pxCount;
              if (n >= frameCount) {
                clearTimeout(timer);
                const stdArr = new Float64Array(pxCount);
                const edgeStds = [];
                let flatStdSum = 0;
                let flatCount = 0;
                let stdSum = 0;
                let stdMax = 0;
                for (let row = 0; row < h; row++) {
                  const rm = row > 0 ? row - 1 : 0;
                  const rp = row + 1 < h ? row + 1 : h - 1;
                  for (let col = 0; col < w; col++) {
                    const cm = col > 0 ? col - 1 : 0;
                    const cp = col + 1 < w ? col + 1 : w - 1;
                    const i = row * w + col;
                    const s = Math.sqrt(m2[i] / Math.max(1, n - 1));
                    stdArr[i] = s;
                    stdSum += s;
                    if (s > stdMax) stdMax = s;
                    const grad =
                      Math.abs(refLuma[row * w + cp] - refLuma[row * w + cm]) +
                      Math.abs(refLuma[rp * w + col] - refLuma[rm * w + col]);
                    if (grad >= edgeGradThreshold) edgeStds.push(s);
                    else {
                      flatStdSum += s;
                      flatCount++;
                    }
                  }
                }
                const sorted = Array.from(stdArr).sort((a, b) => a - b);
                const p95 =
                  sorted[Math.min(sorted.length - 1, Math.floor(0.95 * (sorted.length - 1)))];
                edgeStds.sort((a, b) => a - b);
                const edgeMean =
                  edgeStds.length > 0 ? edgeStds.reduce((a, b) => a + b, 0) / edgeStds.length : 0;
                const edgeP95 =
                  edgeStds.length > 0
                    ? edgeStds[Math.min(edgeStds.length - 1, Math.floor(0.95 * (edgeStds.length - 1)))]
                    : 0;
                const flatMean = flatCount > 0 ? flatStdSum / flatCount : 0;
                let fmMean = 0;
                for (let t = 0; t < n; t++) fmMean += frameMeans[t];
                fmMean /= n;
                let fmVar = 0;
                for (let t = 0; t < n; t++) {
                  const d = frameMeans[t] - fmMean;
                  fmVar += d * d;
                }
                const meanPixelStd01 = stdSum / pxCount;
                resolve({
                  frameCount: n,
                  meanFrameLuma01: fmMean,
                  meanPixelStd01,
                  p95PixelStd01: p95,
                  maxPixelStd01: stdMax,
                  meanPixelStd255: meanPixelStd01 * 255,
                  p95PixelStd255: p95 * 255,
                  frameMeanStd01: Math.sqrt(fmVar / Math.max(1, n - 1)),
                  edgePixelCount: edgeStds.length,
                  flatPixelCount: flatCount,
                  edgeMeanPixelStd255: edgeMean * 255,
                  edgeP95PixelStd255: edgeP95 * 255,
                  flatMeanPixelStd255: flatMean * 255,
                });
                return true;
              }
              return false;
            },
          };
        });
      },
    };
  };
}

// ---------------------------------------------------------------------------
// Page helpers
// ---------------------------------------------------------------------------

async function bootFoundryPage(browser, baseUrl, preset, viewport, verbose = true) {
  const context = await browser.newContext({
    viewport,
    deviceScaleFactor: 1,
  });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (err) => {
    const msg = `pageerror: ${err.message}`;
    errors.push(msg);
    if (verbose) process.stderr.write(`[bench][err] ${msg}\n`);
  });
  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      const text = `console.error: ${msg.text()}`;
      errors.push(text);
      if (verbose) process.stderr.write(`[bench][err] ${text}\n`);
    }
  });
  await page.addInitScript(buildWebGpuProfilerInitScript());

  const url = `${baseUrl}/?inspector=1&probe=1&tour=0&forceModeB=1&hud=0&noHud=1&preset=${preset}`;
  if (verbose)
    process.stderr.write(`[bench] Navigating to ${url} (${viewport.width}x${viewport.height})...\n`);
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(
    () => Boolean((window.__ENGINE__ && window.__GERRY_INSPECTOR__) || window.__ENGINE_BOOT_ERROR__),
    { timeout: 60_000 },
  );
  const bootErr = await page.evaluate(() => window.__ENGINE_BOOT_ERROR__ ?? null);
  if (bootErr) {
    throw new Error(`Sandbox boot error: ${bootErr}`);
  }
  if (verbose) process.stderr.write('[bench] Sandbox booted; waiting for 10 initial frames...\n');
  await waitFrames(page, 10, 30_000);
  await page.evaluate(() => {
    window.__GERRY_INSPECTOR__.setCameraPose([-9.5, 4.2, 11.5], [0.0, 2.0, 0.0]);
  });
  if (verbose) process.stderr.write('[bench] Locked Foundry camera pose (live continuous render).\n');
  return { context, page, errors };
}

async function waitFrames(page, delta, timeoutMs = 20_000) {
  await page.evaluate(
    async ({ n, maxMs }) => {
      const t0 = performance.now();
      const start = window.__GPU_PROF__.swapchainFrameCount;
      while (true) {
        const cur = window.__GPU_PROF__.swapchainFrameCount;
        if (cur >= start + n) return;
        if (performance.now() - t0 > maxMs) {
          throw new Error(
            `waitFrames timed out after ${maxMs}ms (start=${start}, cur=${cur}, wanted=${start + n})`,
          );
        }
        await new Promise((r) => setTimeout(r, 6));
      }
    },
    { n: delta, maxMs: timeoutMs },
  );
}

async function measureCondition(page, label, lookPatch, opts) {
  if (!opts.json) process.stderr.write(`[bench] ${label}...\n`);
  await page.evaluate(async (patch) => {
    await window.__ENGINE__.setLook(patch);
  }, lookPatch);
  await waitFrames(page, opts.warmup);

  const metrics = await page.evaluate(() => window.__ENGINE__.requestMetrics());
  const runSummaries = [];
  let samplePassLog = null;
  let adapterInfo = null;
  let adapterProfile = null;
  let prevHdrFormat = null;
  let taaFormat = null;
  let hasTimestampQuery = false;
  let timestampsQuantized = false;

  for (let r = 0; r < opts.runs; r++) {
    let res = await page.evaluate(
      async ({ frames, captureLog }) => {
        window.__GPU_PROF_CTRL__.startRecording(frames, captureLog);
        return await window.__GPU_PROF_CTRL__.waitRecordingDone();
      },
      { frames: opts.frames, captureLog: r === 0 },
    );
    // If Metal/driver timestamp-query was present but quantized to 0, re-capture Run 0 with queue.onSubmittedWorkDone()
    if (res.hasTimestampQuery && res.timestampsQuantized && (!res.queueSyncMs || res.queueSyncMs.length === 0)) {
      res = await page.evaluate(
        async ({ frames, captureLog }) => {
          window.__GPU_PROF_CTRL__.setForceQueueSync(true);
          window.__GPU_PROF_CTRL__.startRecording(frames, captureLog);
          return await window.__GPU_PROF_CTRL__.waitRecordingDone();
        },
        { frames: opts.frames, captureLog: r === 0 },
      );
    }
    adapterInfo = res.adapterInfo;
    adapterProfile = res.adapterProfile;
    prevHdrFormat =
      metrics.ssilvbActive || metrics.ssrActive ? (res.prevHdrFormat ?? prevHdrFormat) : null;
    taaFormat =
      metrics.aaModeResolved === 'taa' || metrics.aaModeResolved === 'taau'
        ? (res.taaFormat ?? taaFormat)
        : null;
    hasTimestampQuery = res.hasTimestampQuery;
    timestampsQuantized = Boolean(res.timestampsQuantized);
    if (r === 0 && res.samplePassLog) samplePassLog = res.samplePassLog;
    runSummaries.push(
      summarizeGpuFrames(res.gpuFrames, {
        wallFrames: res.wallFrames,
        queueSyncMs: res.queueSyncMs,
        hiZNearActive: Boolean(metrics.hiZActive && (metrics.ssilvbActive || metrics.ssrActive)),
        hiZOcclusionActive: Boolean(metrics.hiZActive),
      }),
    );
  }

  const timingSource =
    runSummaries.some((s) => s.timingSource === 'timestamp-query')
      ? 'timestamp-query'
      : 'queue-sync-wall';

  const agg = {
    label,
    runs: opts.runs,
    framesPerRun: opts.frames,
    backend: metrics.backend,
    ssilvbActive: metrics.ssilvbActive,
    hiZActive: metrics.hiZActive,
    ssrActive: metrics.ssrActive,
    aaModeResolved: metrics.aaModeResolved,
    drawCalls: metrics.drawCalls,
    hasTimestampQuery,
    timestampsQuantized,
    timingSource,
    prevHdrFormat,
    taaFormat,
    adapterInfo,
    adapterProfile,
  };
  const keys = [
    'ssilvbTraceMs',
    'ssilvbTemporalMs',
    'ssilvbBlurHMs',
    'ssilvbBlurVMs',
    'ssilvbTotalMs',
    'legacyAoMs',
    'scenePassMs',
    'prePassMs',
    'hiZNearMs',
    'hiZFarCullMs',
    'prevHdrMs',
    'ssrMs',
    'taaMs',
    'swapchainMs',
    'totalPassMs',
    'spanMs',
    'wallMs',
    'p95TotalPassMs',
    'p95SsilvbTotalMs',
  ];
  for (const k of keys) {
    agg[k] = Number(median(runSummaries.map((s) => s[k])).toFixed(4));
  }
  return { summary: agg, runSummaries, samplePassLog };
}

function rgbaToLinearRgbAndLuma(rgba) {
  const pxCount = rgba.length / 4;
  const linRgb = new Float64Array(pxCount * 3);
  const srgbRgb = new Float64Array(pxCount * 3);
  const linLuma = new Float64Array(pxCount);
  const srgbLuma = new Float64Array(pxCount);
  for (let i = 0; i < pxCount; i++) {
    const r8 = rgba[i * 4];
    const g8 = rgba[i * 4 + 1];
    const b8 = rgba[i * 4 + 2];
    const sr = r8 / 255;
    const sg = g8 / 255;
    const sb = b8 / 255;
    const lr = srgbByteToLinear(r8);
    const lg = srgbByteToLinear(g8);
    const lb = srgbByteToLinear(b8);
    srgbRgb[i * 3] = sr;
    srgbRgb[i * 3 + 1] = sg;
    srgbRgb[i * 3 + 2] = sb;
    linRgb[i * 3] = lr;
    linRgb[i * 3 + 1] = lg;
    linRgb[i * 3 + 2] = lb;
    srgbLuma[i] = 0.2126 * sr + 0.7152 * sg + 0.0722 * sb;
    linLuma[i] = 0.2126 * lr + 0.7152 * lg + 0.0722 * lb;
  }
  return { linRgb, srgbRgb, linLuma, srgbLuma };
}

function float32RgbaToLinearAndSrgb(f32Rgba) {
  const pxCount = f32Rgba.length / 4;
  const linRgb = new Float64Array(pxCount * 3);
  const srgbRgb = new Float64Array(pxCount * 3);
  const linLuma = new Float64Array(pxCount);
  const srgbLuma = new Float64Array(pxCount);
  const ao = new Float64Array(pxCount);
  for (let i = 0; i < pxCount; i++) {
    const lr = Math.max(0, f32Rgba[i * 4]);
    const lg = Math.max(0, f32Rgba[i * 4 + 1]);
    const lb = Math.max(0, f32Rgba[i * 4 + 2]);
    ao[i] = Math.max(0, Math.min(1, f32Rgba[i * 4 + 3]));
    linRgb[i * 3] = lr;
    linRgb[i * 3 + 1] = lg;
    linRgb[i * 3 + 2] = lb;
    const sr = linearToSrgb01(lr);
    const sg = linearToSrgb01(lg);
    const sb = linearToSrgb01(lb);
    srgbRgb[i * 3] = sr;
    srgbRgb[i * 3 + 1] = sg;
    srgbRgb[i * 3 + 2] = sb;
    linLuma[i] = 0.2126 * lr + 0.7152 * lg + 0.0722 * lb;
    srgbLuma[i] = 0.2126 * sr + 0.7152 * sg + 0.0722 * sb;
  }
  return { linRgb, srgbRgb, linLuma, srgbLuma, ao };
}

// ---------------------------------------------------------------------------
// Main Empirical Suite
// ---------------------------------------------------------------------------

async function runPerfSuite(browser, baseUrl, opts) {
  const results = {
    high60hzResolutions: [],
    high60hz1080pRadiusSweep: [],
    high60hz1080pFullStack: null,
    competitive120hz1080p: [],
    samplePassLog1080pGiOn: null,
    samplePassLog1080pGiOff: null,
    errors: [],
  };

  const resolutions = [
    { name: '720p', width: 1280, height: 720 },
    { name: '1080p', width: 1920, height: 1080 },
    { name: '1440p', width: 2560, height: 1440 },
  ];

  const { context: ctxHigh, page: pageHigh, errors: errHigh } = await bootFoundryPage(
    browser,
    baseUrl,
    'high',
    { width: 1920, height: 1080 },
  );
  try {
    for (const res of resolutions) {
      await pageHigh.setViewportSize({ width: res.width, height: res.height });
      await waitFrames(pageHigh, 12);
      const mp = (res.width * res.height) / 1e6;

      const off = await measureCondition(
        pageHigh,
        `high-60hz ${res.name} GI OFF (GTAO-only)`,
        {
          post: {
            aaMode: 'smaa',
            ssr: { enabled: false },
            gtao: { enabled: true },
            gi: { enabled: false },
          },
        },
        opts,
      );
      const on = await measureCondition(
        pageHigh,
        `high-60hz ${res.name} GI ON (2x4, R=3.5m)`,
        {
          post: {
            aaMode: 'smaa',
            ssr: { enabled: false },
            gtao: { enabled: true },
            gi: {
              enabled: true,
              intensity: 1.0,
              radius: 3.5,
              slices: 2,
              steps: 4,
              temporalAlpha: 0.12,
            },
          },
        },
        opts,
      );

      if (res.name === '1080p') {
        results.samplePassLog1080pGiOff = off.samplePassLog;
        results.samplePassLog1080pGiOn = on.samplePassLog;
      }

      const deltaTotalPassMs = Number((on.summary.totalPassMs - off.summary.totalPassMs).toFixed(4));
      const deltaSpanMs = Number((on.summary.spanMs - off.summary.spanMs).toFixed(4));
      results.high60hzResolutions.push({
        resolution: res.name,
        width: res.width,
        height: res.height,
        megapixels: Number(mp.toFixed(3)),
        giOff: off.summary,
        giOn: on.summary,
        deltaTotalPassMs,
        deltaSpanMs,
        ssilvbMsPerMp: Number((on.summary.ssilvbTotalMs / mp).toFixed(4)),
        deltaMsPerMp: Number((deltaTotalPassMs / mp).toFixed(4)),
      });
    }

    // World radius sweep at 1080p (verifies hiZNear cache-collapse invariance)
    await pageHigh.setViewportSize({ width: 1920, height: 1080 });
    await waitFrames(pageHigh, 12);
    for (const radius of [1.5, 3.5, 7.0, 12.0]) {
      const m = await measureCondition(
        pageHigh,
        `high-60hz 1080p GI ON R=${radius}m`,
        {
          post: {
            aaMode: 'smaa',
            ssr: { enabled: false },
            gtao: { enabled: true },
            gi: {
              enabled: true,
              intensity: 1.0,
              radius,
              slices: 2,
              steps: 4,
              temporalAlpha: 0.12,
            },
          },
        },
        opts,
      );
      results.high60hz1080pRadiusSweep.push({
        radiusM: radius,
        ssilvbTraceMs: m.summary.ssilvbTraceMs,
        ssilvbTemporalMs: m.summary.ssilvbTemporalMs,
        ssilvbBlurHMs: m.summary.ssilvbBlurHMs,
        ssilvbBlurVMs: m.summary.ssilvbBlurVMs,
        ssilvbTotalMs: m.summary.ssilvbTotalMs,
        hiZNearMs: m.summary.hiZNearMs,
        totalPassMs: m.summary.totalPassMs,
        spanMs: m.summary.spanMs,
      });
    }

    // Full-stack 1080p (SSR ON + TAAU 0.75x): GI OFF vs GI ON
    const fullOff = await measureCondition(
      pageHigh,
      'high-60hz 1080p Full-Stack (SSR+TAAU0.75) GI OFF',
      {
        post: {
          aaMode: 'taau',
          taa: { renderScale: 0.75 },
          ssr: { enabled: true },
          gtao: { enabled: true },
          gi: { enabled: false },
        },
      },
      opts,
    );
    const fullOn = await measureCondition(
      pageHigh,
      'high-60hz 1080p Full-Stack (SSR+TAAU0.75) GI ON',
      {
        post: {
          aaMode: 'taau',
          taa: { renderScale: 0.75 },
          ssr: { enabled: true },
          gtao: { enabled: true },
          gi: {
            enabled: true,
            intensity: 1.0,
            radius: 3.5,
            slices: 2,
            steps: 4,
            temporalAlpha: 0.12,
          },
        },
      },
      opts,
    );
    results.high60hz1080pFullStack = {
      giOff: fullOff.summary,
      giOn: fullOn.summary,
      deltaTotalPassMs: Number((fullOn.summary.totalPassMs - fullOff.summary.totalPassMs).toFixed(4)),
      deltaSpanMs: Number((fullOn.summary.spanMs - fullOff.summary.spanMs).toFixed(4)),
    };

    results.errors.push(...errHigh);
    await pageHigh.evaluate(() => window.__ENGINE__?.dispose()).catch(() => {});
  } finally {
    await ctxHigh.close();
  }

  // competitive-120hz 1080p (GTAO-only default vs opt-in SSILVB 1x4 + radius sweep)
  const { context: ctx120, page: page120, errors: err120 } = await bootFoundryPage(
    browser,
    baseUrl,
    '120hz',
    { width: 1920, height: 1080 },
  );
  try {
    const cOff = await measureCondition(
      page120,
      'competitive-120hz 1080p Default (GTAO-only)',
      {
        post: {
          aaMode: 'smaa',
          ssr: { enabled: false },
          gtao: { enabled: true },
          gi: { enabled: false },
        },
      },
      opts,
    );
    results.competitive120hz1080p.push({
      mode: 'default-gtao-only',
      radiusM: null,
      ...cOff.summary,
      deltaVsDefaultPassMs: 0,
    });
    for (const radius of [1.5, 3.5, 7.0]) {
      const cOn = await measureCondition(
        page120,
        `competitive-120hz 1080p Opt-In GI (1x4, R=${radius}m)`,
        {
          post: {
            aaMode: 'smaa',
            ssr: { enabled: false },
            gtao: { enabled: true },
            gi: {
              enabled: true,
              intensity: 1.0,
              radius,
              slices: 1,
              steps: 4,
              temporalAlpha: 0.12,
            },
          },
        },
        opts,
      );
      results.competitive120hz1080p.push({
        mode: 'opt-in-ssilvb-1x4',
        radiusM: radius,
        ...cOn.summary,
        deltaVsDefaultPassMs: Number((cOn.summary.totalPassMs - cOff.summary.totalPassMs).toFixed(4)),
      });
    }
    results.errors.push(...err120);
    await page120.evaluate(() => window.__ENGINE__?.dispose()).catch(() => {});
  } finally {
    await ctx120.close();
  }

  return results;
}

async function runQualitySuite(browser, baseUrl, opts) {
  const viewport = { width: 1280, height: 720 };
  const swapCropW = 512;
  const swapCropH = 512;
  const swapCropX = Math.floor((viewport.width - swapCropW) / 2);
  const swapCropY = Math.floor((viewport.height - swapCropH) / 2);
  // Half-res SSILVB Denoised RT is 640x360 (SMAA) / 480x270 (TAAU 0.75x) -> centered 256x256 crop fits both
  const rtCropW = 256;
  const rtCropH = 256;

  if (!opts.json) process.stderr.write('[bench] Booting Foundry 3D quality verification suite...\n');
  const { context, page, errors } = await bootFoundryPage(browser, baseUrl, 'high', viewport);
  try {
    const staticPos = [-9.5, 4.2, 11.5];
    const staticTarget = [0.0, 2.0, 0.0];
    await page.evaluate(
      async ({ pos, target }) => {
        window.__GERRY_INSPECTOR__.setPaused(true);
        window.__GERRY_INSPECTOR__.setCameraPose(pos, target);
        await window.__ENGINE__.setLook({
          preset: 'foundry-breach',
          post: {
            aaMode: 'smaa',
            ssr: { enabled: false },
            gtao: { enabled: true },
            gi: {
              enabled: true,
              intensity: 1.0,
              radius: 3.5,
              slices: 2,
              steps: 4,
              temporalAlpha: 0.12,
            },
          },
        });
      },
      { pos: staticPos, target: staticTarget },
    );

    const stepPausedFrames = async (count, pos = staticPos, target = staticTarget) => {
      if (count <= 0) return;
      await page.evaluate(
        async ({ n, p, t }) => {
          for (let i = 0; i < n; i++) {
            const before = window.__GPU_PROF__.swapchainFrameCount;
            window.__GERRY_INSPECTOR__.setCameraPose(p, t);
            const t0 = performance.now();
            while (window.__GPU_PROF__.swapchainFrameCount <= before) {
              if (performance.now() - t0 > 10_000) {
                throw new Error(`stepPausedFrames timed out at step ${i}/${n}`);
              }
              await new Promise((r) => setTimeout(r, 4));
            }
          }
        },
        { n: count, p: pos, t: target },
      );
    };

    const capturePausedSwapchain = async (pos = staticPos, target = staticTarget) => {
      const b64 = await page.evaluate(
        async ({ x, y, w, h, p, t }) => {
          const capPromise = window.__GPU_PROF_CTRL__.captureSingleCropBase64(x, y, w, h);
          window.__GERRY_INSPECTOR__.setCameraPose(p, t);
          return await capPromise;
        },
        { x: swapCropX, y: swapCropY, w: swapCropW, h: swapCropH, p: pos, t: target },
      );
      const buf = Buffer.from(b64, 'base64');
      return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    };

    const capturePausedSsilvbRt = async (pos = staticPos, target = staticTarget) => {
      const b64 = await page.evaluate(
        async ({ w, h, p, t }) => {
          const capPromise = window.__GPU_PROF_CTRL__.captureSsilvbDenoisedBase64(w, h);
          window.__GERRY_INSPECTOR__.setCameraPose(p, t);
          return await capPromise;
        },
        { w: rtCropW, h: rtCropH, p: pos, t: target },
      );
      const buf = Buffer.from(b64, 'base64');
      return new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4);
    };

    const runPausedSwapchainBatch = async (
      frameCount,
      fnName,
      pos = staticPos,
      target = staticTarget,
    ) => {
      return await page.evaluate(
        async ({ x, y, w, h, n, fn, p, t }) => {
          const taskPromise = window.__GPU_PROF_CTRL__[fn](x, y, w, h, n);
          for (let i = 0; i < n; i++) {
            const before = window.__GPU_PROF__.swapchainFrameCount;
            window.__GERRY_INSPECTOR__.setCameraPose(p, t);
            const t0 = performance.now();
            while (
              window.__GPU_PROF__.swapchainFrameCount <= before ||
              window.__GPU_PROF__.captureInFlight
            ) {
              if (performance.now() - t0 > 10_000) {
                throw new Error(`${fn} timed out at frame ${i}/${n}`);
              }
              await new Promise((r) => setTimeout(r, 4));
            }
          }
          return await taskPromise;
        },
        {
          x: swapCropX,
          y: swapCropY,
          w: swapCropW,
          h: swapCropH,
          n: frameCount,
          fn: fnName,
          p: pos,
          t: target,
        },
      );
    };

    const runPausedSsilvbRtBatch = async (
      frameCount,
      fnName,
      pos = staticPos,
      target = staticTarget,
    ) => {
      return await page.evaluate(
        async ({ w, h, n, fn, p, t }) => {
          const taskPromise = window.__GPU_PROF_CTRL__[fn](w, h, n);
          for (let i = 0; i < n; i++) {
            const before = window.__GPU_PROF__.swapchainFrameCount;
            window.__GERRY_INSPECTOR__.setCameraPose(p, t);
            const t0 = performance.now();
            while (
              window.__GPU_PROF__.swapchainFrameCount <= before ||
              window.__GPU_PROF__.captureInFlight
            ) {
              if (performance.now() - t0 > 10_000) {
                throw new Error(`${fn} timed out at frame ${i}/${n}`);
              }
              await new Promise((r) => setTimeout(r, 4));
            }
          }
          return await taskPromise;
        },
        { w: rtCropW, h: rtCropH, n: frameCount, fn: fnName, p: pos, t: target },
      );
    };

    const compareImages = (candImg, refImg, w, h) => ({
      linear: computeRgbErrorMetrics(candImg.linRgb, refImg.linRgb, 1.0),
      srgb: computeRgbErrorMetrics(candImg.srgbRgb, refImg.srgbRgb, 1.0),
      ssimSrgb: computeSsim(candImg.srgbLuma, refImg.srgbLuma, w, h),
      ssimLinear: computeSsim(candImg.linLuma, refImg.linLuma, w, h),
      psd2dSrgb: compute2dResidualPsd(candImg.srgbLuma, refImg.srgbLuma, w, h, Math.min(w, h, 256)),
      psd2dLinear: compute2dResidualPsd(candImg.linLuma, refImg.linLuma, w, h, Math.min(w, h, 256)),
    });

    const decodeFloat32RgbaRef = (b64) => {
      const buf = Buffer.from(b64, 'base64');
      const f32 = new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4);
      return float32RgbaToLinearAndSrgb(f32);
    };

    await stepPausedFrames(24);

    // 1. Direct Linear HDR `GtaoSsilvb / Denoised (RGBA16F)` evaluation (ZERO post-FX or 8-bit contamination!)
    if (!opts.json) {
      process.stderr.write(
        '[bench] Capturing direct linear HDR GtaoSsilvb/Denoised (RGBA16F) live & 64-frame shimmer...\n',
      );
    }
    const rtDimsSmaa = await page.evaluate(() => window.__GPU_PROF_CTRL__.getSsilvbDenoisedSize());
    const liveRtImg = float32RgbaToLinearAndSrgb(await capturePausedSsilvbRt());
    let liveRtMeanLuma = 0;
    for (let i = 0; i < liveRtImg.srgbLuma.length; i++) liveRtMeanLuma += liveRtImg.srgbLuma[i];
    liveRtMeanLuma /= liveRtImg.srgbLuma.length;
    if (liveRtMeanLuma < 0.01) {
      throw new Error(`Direct SSILVB Denoised RGBA16F capture appears black (meanSrgbLuma=${liveRtMeanLuma})`);
    }
    const directRtShimmerSmaa = await runPausedSsilvbRtBatch(64, 'measureSsilvbDenoisedShimmer');

    // Raw 1-frame (slices=2, steps=4, temporalAlpha=1.0)
    await page.evaluate(async () => {
      await window.__ENGINE__.setLook({
        post: { gi: { enabled: true, slices: 2, steps: 4, temporalAlpha: 1.0 } },
      });
    });
    await stepPausedFrames(4);
    const rawRtImg = float32RgbaToLinearAndSrgb(await capturePausedSsilvbRt());

    if (!opts.json) {
      process.stderr.write(
        `[bench] Accumulating ${opts.refFrames}-frame direct linear RGBA16F static references (2x4 matched + 4x8 high-ray)...\n`,
      );
    }
    const ref2x4RtB64 = await runPausedSsilvbRtBatch(
      opts.refFrames,
      'accumulateSsilvbDenoisedRefBase64',
    );
    const ref2x4Rt = decodeFloat32RgbaRef(ref2x4RtB64);

    await page.evaluate(async () => {
      await window.__ENGINE__.setLook({
        post: { gi: { enabled: true, slices: 4, steps: 8, temporalAlpha: 1.0 } },
      });
    });
    await stepPausedFrames(4);
    const ref4x8RtB64 = await runPausedSsilvbRtBatch(
      opts.refFrames,
      'accumulateSsilvbDenoisedRefBase64',
    );
    const ref4x8Rt = decodeFloat32RgbaRef(ref4x8RtB64);

    const rawVsMatchedRt = compareImages(rawRtImg, ref2x4Rt, rtCropW, rtCropH);
    const liveVsMatchedRt = compareImages(liveRtImg, ref2x4Rt, rtCropW, rtCropH);
    const rawVsHighRayRt = compareImages(rawRtImg, ref4x8Rt, rtCropW, rtCropH);
    const liveVsHighRayRt = compareImages(liveRtImg, ref4x8Rt, rtCropW, rtCropH);

    // 1b. Also verify full-res G-Buffer isolation `'gi'` swapchain output with post-FX neutralized
    // Neutralize post-FX BEFORE freezing PrevHdrPyramid via gbuffer-isolation so `PrevHdrPyramid`
    // captures fresh PBR HDR radiance before freeze (avoiding `aaMode` rebuild invalidation).
    await page.evaluate(async () => {
      await window.__ENGINE__.setLook({
        preset: 'foundry-breach',
        post: {
          aaMode: 'none',
          bloom: { enabled: false },
          godrays: { enabled: false },
          localVolumetric: { enabled: false },
          sharpen: 0,
          toneMapping: 'neutral',
          exposure: 1.0,
          whiteBalance: [1, 1, 1],
          grade: {
            slope: [1, 1, 1],
            offset: [0, 0, 0],
            power: [1, 1, 1],
            saturation: 1.0,
            vignette: 0,
            lutIntensity: 0,
          },
          ssr: { enabled: false },
          gtao: { enabled: true },
          gi: { enabled: true, intensity: 1.0, radius: 3.5, slices: 2, steps: 4, temporalAlpha: 0.12 },
        },
      });
    });
    await stepPausedFrames(20);
    const isoRes = await page.evaluate(() =>
      window.__GERRY_INSPECTOR__.setVisualDebugMode('gbuffer-isolation', { subMode: 'gi' }),
    );
    if (!isoRes.supported) {
      throw new Error(`gbuffer-isolation 'gi' unexpectedly unsupported: ${isoRes.reason ?? 'unknown'}`);
    }
    await stepPausedFrames(16);
    const isoGiSwapImg = rgbaToLinearRgbAndLuma(await capturePausedSwapchain());
    let isoGiSwapMeanLuma = 0;
    for (let i = 0; i < isoGiSwapImg.srgbLuma.length; i++) isoGiSwapMeanLuma += isoGiSwapImg.srgbLuma[i];
    isoGiSwapMeanLuma /= isoGiSwapImg.srgbLuma.length;
    if (isoGiSwapMeanLuma < 0.015) {
      throw new Error(`Full-res isolated 'gi' swapchain appears black (meanLuma=${isoGiSwapMeanLuma})`);
    }
    const isoGiSwapShimmerSmaa = await runPausedSwapchainBatch(64, 'measureStationaryShimmer');

    // Restore normal Foundry 3D PBR look
    await page.evaluate(async () => {
      window.__GERRY_INSPECTOR__.setVisualDebugMode(null);
      await window.__ENGINE__.setLook({
        preset: 'foundry-breach',
        post: {
          aaMode: 'smaa',
          ssr: { enabled: false },
          gtao: { enabled: true },
          gi: { enabled: true, intensity: 1.0, radius: 3.5, slices: 2, steps: 4, temporalAlpha: 0.12 },
        },
      });
    });
    await stepPausedFrames(24);

    // 2. 64-Frame Stationary Shimmer: Full PBR (SMAA, TAAU GI ON, TAAU GI OFF) + Direct RGBA16F SSILVB under TAAU 0.75x
    if (!opts.json) {
      process.stderr.write(
        '[bench] Measuring 64-frame stationary shimmer (Full PBR SMAA/TAAU + Direct RGBA16F SSILVB TAAU)...\n',
      );
    }
    const pbrShimmerSmaa = await runPausedSwapchainBatch(64, 'measureStationaryShimmer');

    await page.evaluate(async () => {
      await window.__ENGINE__.setLook({
        post: { aaMode: 'taau', taa: { renderScale: 0.75 }, gi: { enabled: true } },
      });
    });
    await stepPausedFrames(24);
    const pbrShimmerTaau = await runPausedSwapchainBatch(64, 'measureStationaryShimmer');
    const directRtShimmerTaau = await runPausedSsilvbRtBatch(64, 'measureSsilvbDenoisedShimmer');

    await page.evaluate(async () => {
      await window.__ENGINE__.setLook({
        post: { aaMode: 'taau', taa: { renderScale: 0.75 }, gi: { enabled: false } },
      });
    });
    await stepPausedFrames(24);
    const pbrShimmerTaauGiOff = await runPausedSwapchainBatch(64, 'measureStationaryShimmer');

    // 3. Exact-frame camera-orbit & >20m cut convergence (BOTH direct RGBA16F SSILVB & Full PBR, SMAA & TAAU)
    async function runOrbitAndCutConvergence(aaMode, source) {
      if (!opts.json) {
        process.stderr.write(
          `[bench] Running camera-orbit & cut convergence (${aaMode}, ${source})...\n`,
        );
      }
      await page.evaluate(async (mode) => {
        await window.__ENGINE__.setLook({
          preset: 'foundry-breach',
          post: {
            aaMode: mode,
            ...(mode === 'taau' ? { taa: { renderScale: 0.75 } } : {}),
            ssr: { enabled: false },
            gtao: { enabled: true },
            gi: { enabled: true, slices: 2, steps: 4, temporalAlpha: 0.12 },
          },
        });
      }, aaMode);
      await stepPausedFrames(16);

      const isRt = source === 'ssilvb-denoised';
      const w = isRt ? rtCropW : swapCropW;
      const h = isRt ? rtCropH : swapCropH;
      const captureFrame = async (pos, target) =>
        isRt
          ? float32RgbaToLinearAndSrgb(await capturePausedSsilvbRt(pos, target))
          : rgbaToLinearRgbAndLuma(await capturePausedSwapchain(pos, target));

      const orbitSteps = 24;
      const startDeg = 35;
      const stepDeg = 2.5;
      const orbitR = 14.5;
      const posForStep = (s) => {
        const rad = ((startDeg + s * stepDeg) * Math.PI) / 180;
        return [-Math.sin(rad) * orbitR, 4.2, Math.cos(rad) * orbitR];
      };
      for (let s = 0; s < orbitSteps; s++) {
        await stepPausedFrames(1, posForStep(s), staticTarget);
      }
      const finalOrbitPos = posForStep(orbitSteps);

      // Exact frame indexing: t=0 is the exact arrival frame (step `orbitSteps`), t=k is exact frame k after stop.
      const sampleTicks = [0, 1, 2, 4, 8, 12, 16, 24];
      const captured = new Map();
      captured.set(0, await captureFrame(finalOrbitPos, staticTarget));
      let curT = 0;
      for (const targetT of sampleTicks.slice(1)) {
        const skip = targetT - curT - 1;
        if (skip > 0) await stepPausedFrames(skip, finalOrbitPos, staticTarget);
        captured.set(targetT, await captureFrame(finalOrbitPos, staticTarget));
        curT = targetT;
      }
      const refSkip = 48 - curT - 1;
      if (refSkip > 0) await stepPausedFrames(refSkip, finalOrbitPos, staticTarget);
      const convergedOrbit = await captureFrame(finalOrbitPos, staticTarget);
      const orbitCurve = sampleTicks.map((t) => {
        const img = captured.get(t);
        const m = computeRgbErrorMetrics(img.srgbRgb, convergedOrbit.srgbRgb);
        return {
          frame: t,
          psnrDb: Number(m.psnrDb.toFixed(2)),
          mae: Number(m.mae.toFixed(5)),
          ssim: Number(computeSsim(img.srgbLuma, convergedOrbit.srgbLuma, w, h).toFixed(5)),
        };
      });

      // Hard >20 m teleport / camera cut: t=1 is the exact first frame at `cutPos`
      const cutPos = [14.0, 4.5, -12.0];
      const cutTicks = [1, 2, 4, 8, 12];
      const cutCaptured = new Map();
      curT = 0;
      for (const targetT of cutTicks) {
        const skip = targetT - curT - 1;
        if (skip > 0) await stepPausedFrames(skip, cutPos, staticTarget);
        cutCaptured.set(targetT, await captureFrame(cutPos, staticTarget));
        curT = targetT;
      }
      const cutRefSkip = 40 - curT - 1;
      if (cutRefSkip > 0) await stepPausedFrames(cutRefSkip, cutPos, staticTarget);
      const convergedCut = await captureFrame(cutPos, staticTarget);
      const cutCurve = cutTicks.map((t) => {
        const img = cutCaptured.get(t);
        const m = computeRgbErrorMetrics(img.srgbRgb, convergedCut.srgbRgb);
        return {
          frame: t,
          psnrDb: Number(m.psnrDb.toFixed(2)),
          mae: Number(m.mae.toFixed(5)),
          ssim: Number(computeSsim(img.srgbLuma, convergedCut.srgbLuma, w, h).toFixed(5)),
        };
      });

      return { aaMode, source, orbitCurve, cutCurve };
    }

    const orbitSmaaRt = await runOrbitAndCutConvergence('smaa', 'ssilvb-denoised');
    const orbitTaauRt = await runOrbitAndCutConvergence('taau', 'ssilvb-denoised');
    const orbitSmaaPbr = await runOrbitAndCutConvergence('smaa', 'swapchain');
    const orbitTaauPbr = await runOrbitAndCutConvergence('taau', 'swapchain');

    // 4. 1080p TAAU 0.75x Stationary + Live Unpaused Dynamic-Actor Shimmer (with Edge-Contrast Mask)
    if (!opts.json) {
      process.stderr.write(
        '[bench] Measuring 1080p TAAU 0.75x stationary & live unpaused dynamic-actor shimmer...\n',
      );
    }
    const vp1080 = { width: 1920, height: 1080 };
    const crop1080W = 512;
    const crop1080H = 512;
    const crop1080X = Math.floor((vp1080.width - crop1080W) / 2);
    const crop1080Y = Math.floor((vp1080.height - crop1080H) / 2);
    await page.setViewportSize(vp1080);
    await page.evaluate(async ({ pos, target }) => {
      window.__GERRY_INSPECTOR__.setPaused(true);
      window.__GERRY_INSPECTOR__.setCameraPose(pos, target);
      await window.__ENGINE__.setLook({
        preset: 'foundry-breach',
        post: {
          aaMode: 'taau',
          taa: { renderScale: 0.75 },
          ssr: { enabled: false },
          gtao: { enabled: true },
          gi: { enabled: true, intensity: 1.0, radius: 3.5, slices: 2, steps: 4, temporalAlpha: 0.12 },
        },
      });
    }, { pos: staticPos, target: staticTarget });
    await stepPausedFrames(24);
    const runBatch1080Paused = async (giOn) => {
      await page.evaluate(async (on) => {
        await window.__ENGINE__.setLook({ post: { gi: { enabled: on } } });
      }, giOn);
      await stepPausedFrames(24);
      return await page.evaluate(
        async ({ x, y, w, h, p, t }) => {
          const prom = window.__GPU_PROF_CTRL__.measureEdgeMaskedShimmer(x, y, w, h, 64, 0.06);
          for (let i = 0; i < 64; i++) {
            const before = window.__GPU_PROF__.swapchainFrameCount;
            window.__GERRY_INSPECTOR__.setCameraPose(p, t);
            const t0 = performance.now();
            while (
              window.__GPU_PROF__.swapchainFrameCount <= before ||
              window.__GPU_PROF__.captureInFlight
            ) {
              if (performance.now() - t0 > 10_000) throw new Error('1080p paused shimmer timeout');
              await new Promise((r) => setTimeout(r, 4));
            }
          }
          return await prom;
        },
        { x: crop1080X, y: crop1080Y, w: crop1080W, h: crop1080H, p: staticPos, t: staticTarget },
      );
    };
    const taau1080pStationaryGiOn = await runBatch1080Paused(true);
    const taau1080pStationaryGiOff = await runBatch1080Paused(false);

    // Live unpaused dynamic-actor pass (exercises live EngineVelocityNode + VAT motion + disocclusions)
    const runBatch1080Dynamic = async (giOn) => {
      await page.evaluate(async ({ on, p, t }) => {
        window.__GERRY_INSPECTOR__.setPaused(false);
        window.__GERRY_INSPECTOR__.setCameraPose(p, t);
        await window.__ENGINE__.setLook({ post: { gi: { enabled: on } } });
      }, { on: giOn, p: staticPos, t: staticTarget });
      await waitFrames(page, 24);
      return await page.evaluate(
        async ({ x, y, w, h }) => await window.__GPU_PROF_CTRL__.measureEdgeMaskedShimmer(x, y, w, h, 64, 0.06),
        { x: crop1080X, y: crop1080Y, w: crop1080W, h: crop1080H },
      );
    };
    const taau1080pDynamicGiOn = await runBatch1080Dynamic(true);
    const taau1080pDynamicGiOff = await runBatch1080Dynamic(false);

    const taau1080pStats = await page.evaluate(() => ({
      adapterProfile: window.__GPU_PROF__.adapterProfile,
      prevHdrFormat: window.__GPU_PROF__.prevHdrFormat,
      taaFormat: window.__GPU_PROF__.taaFormat,
      diagnostics: window.__ENGINE__.getRenderDiagnostics?.() ?? null,
    }));

    await page.evaluate(() => window.__ENGINE__?.dispose()).catch(() => {});

    return {
      viewport,
      swapchainCrop: { x: swapCropX, y: swapCropY, width: swapCropW, height: swapCropH },
      ssilvbDenoisedRt: {
        smaaTextureSize: rtDimsSmaa,
        crop: { width: rtCropW, height: rtCropH },
      },
      referenceConfig: {
        frames: opts.refFrames,
        matchedRefSamplesPerPx: opts.refFrames * 2 * 4 * 2,
        highRayRefSamplesPerPx: opts.refFrames * 4 * 8 * 2,
      },
      directLinearHdrSsilvb: {
        liveMeanSrgbLuma01: Number(liveRtMeanLuma.toFixed(4)),
        vsMatched2x4Ref: {
          raw1Frame: rawVsMatchedRt,
          liveSsilvb: liveVsMatchedRt,
          temporalPsnrGainDb: Number(
            (liveVsMatchedRt.linear.psnrDb - rawVsMatchedRt.linear.psnrDb).toFixed(2),
          ),
          temporalMseReductionX: Number(
            (rawVsMatchedRt.linear.mse / Math.max(liveVsMatchedRt.linear.mse, 1e-12)).toFixed(2),
          ),
        },
        vsHighRay4x8Ref: {
          raw1Frame: rawVsHighRayRt,
          liveSsilvb: liveVsHighRayRt,
          temporalPsnrGainDb: Number(
            (liveVsHighRayRt.linear.psnrDb - rawVsHighRayRt.linear.psnrDb).toFixed(2),
          ),
          temporalMseReductionX: Number(
            (rawVsHighRayRt.linear.mse / Math.max(liveVsHighRayRt.linear.mse, 1e-12)).toFixed(2),
          ),
        },
      },
      isolatedGiSwapchainNeutralPost: {
        meanSrgbLuma01: Number(isoGiSwapMeanLuma.toFixed(4)),
        shimmer64: isoGiSwapShimmerSmaa,
      },
      stationaryShimmer64: {
        directSsilvbRtSmaa: directRtShimmerSmaa,
        directSsilvbRtTaau075: directRtShimmerTaau,
        isolatedGiSwapchainNeutral: isoGiSwapShimmerSmaa,
        fullPbrSmaa: pbrShimmerSmaa,
        fullPbrTaau075GiOn: pbrShimmerTaau,
        fullPbrTaau075GiOff: pbrShimmerTaauGiOff,
      },
      taau1080p64: {
        viewport: vp1080,
        crop: { x: crop1080X, y: crop1080Y, width: crop1080W, height: crop1080H },
        stationaryGiOn: taau1080pStationaryGiOn,
        stationaryGiOff: taau1080pStationaryGiOff,
        dynamicActorsGiOn: taau1080pDynamicGiOn,
        dynamicActorsGiOff: taau1080pDynamicGiOff,
        prevHdrFormat: taau1080pStats.prevHdrFormat,
        taaFormat: taau1080pStats.taaFormat,
      },
      orbitAndCutConvergence: {
        directSsilvbSmaa: orbitSmaaRt,
        directSsilvbTaau075: orbitTaauRt,
        fullPbrSmaa: orbitSmaaPbr,
        fullPbrTaau075: orbitTaauPbr,
      },
      adapterProfile: taau1080pStats.adapterProfile,
      errors,
    };
  } finally {
    await context.close();
  }
}

function formatAdapterName(adapter) {
  if (!adapter) return 'unknown';
  const name = adapter.description || adapter.device || adapter.architecture || 'unknown';
  return `${name} (${adapter.vendor || '?'})`;
}

function printHumanSummary(report) {
  console.log(
    '\n================ F2a EngineGtaoSsilvbNode — Empirical Hardware WebGPU Report ================',
  );
  if (report.perf) {
    const firstSummary = report.perf.high60hzResolutions[0]?.giOn;
    const adapter = firstSummary?.adapterInfo;
    const hasTs = firstSummary?.hasTimestampQuery;
    const timingSrc = firstSummary?.timingSource ?? 'timestamp-query';
    const prevHdrFmt = firstSummary?.prevHdrFormat ?? '?';
    const taaFmt = firstSummary?.taaFormat ?? '?';
    console.log(
      `GPU Adapter: ${formatAdapterName(adapter)} | timestamp-query: ${hasTs} | ` +
        `timingSource: ${timingSrc} | PrevHdr: ${prevHdrFmt} | TAA: ${taaFmt}`,
    );
    console.log('\n--- 1. high-60hz Resolution Sweep (SMAA, SSR OFF, medians in ms) ---');
    for (const r of report.perf.high60hzResolutions) {
      console.log(
        `  ${r.resolution.padEnd(5)} (${r.megapixels.toFixed(2)} MP) | ` +
          `GI OFF: ${r.giOff.totalPassMs.toFixed(3)} ms | ` +
          `GI ON: ${r.giOn.totalPassMs.toFixed(3)} ms | ` +
          `Delta: ${r.deltaTotalPassMs >= 0 ? '+' : ''}${r.deltaTotalPassMs.toFixed(3)} ms | ` +
          `SSILVB 4-pass: ${r.giOn.ssilvbTotalMs.toFixed(3)} ms ` +
          `(Trace ${r.giOn.ssilvbTraceMs.toFixed(3)} + Temp ${r.giOn.ssilvbTemporalMs.toFixed(3)} + ` +
          `BlurH ${r.giOn.ssilvbBlurHMs.toFixed(3)} + BlurV ${r.giOn.ssilvbBlurVMs.toFixed(3)}) | ` +
          `HiZNear ${r.giOn.hiZNearMs.toFixed(3)} + PrevHdr ${r.giOn.prevHdrMs.toFixed(3)} | ` +
          `PrePass ${r.giOn.prePassMs.toFixed(3)} / Scene ${r.giOn.scenePassMs.toFixed(3)} | ` +
          `${r.ssilvbMsPerMp.toFixed(3)} ms/MP`,
      );
    }
    console.log('\n--- 2. high-60hz 1080p Radius Sweep (hiZNear cache-collapse invariance) ---');
    for (const r of report.perf.high60hz1080pRadiusSweep) {
      console.log(
        `  R=${String(r.radiusM).padStart(4)} m | Trace: ${r.ssilvbTraceMs.toFixed(3)} ms | ` +
          `SSILVB 4-pass: ${r.ssilvbTotalMs.toFixed(3)} ms | HiZNear: ${r.hiZNearMs.toFixed(3)} ms | ` +
          `Total GPU: ${r.totalPassMs.toFixed(3)} ms`,
      );
    }
    if (report.perf.high60hz1080pFullStack) {
      const f = report.perf.high60hz1080pFullStack;
      console.log('\n--- 3. high-60hz 1080p Full-Stack (SSR ON + TAAU 0.75x) ---');
      console.log(
        `  GI OFF: ${f.giOff.totalPassMs.toFixed(3)} ms (SSR ${f.giOff.ssrMs.toFixed(3)}, TAA ${f.giOff.taaMs.toFixed(3)}) | ` +
          `GI ON: ${f.giOn.totalPassMs.toFixed(3)} ms (SSILVB ${f.giOn.ssilvbTotalMs.toFixed(3)}, SSR ${f.giOn.ssrMs.toFixed(3)}, TAA ${f.giOn.taaMs.toFixed(3)}) | ` +
          `Delta: ${f.deltaTotalPassMs >= 0 ? '+' : ''}${f.deltaTotalPassMs.toFixed(3)} ms`,
      );
    }
    console.log('\n--- 4. competitive-120hz 1080p (GTAO-only default vs opt-in SSILVB 1x4) ---');
    for (const c of report.perf.competitive120hz1080p) {
      console.log(
        `  ${c.mode.padEnd(18)} R=${String(c.radiusM ?? '-').padStart(3)} | ` +
          `SSILVB: ${c.ssilvbTotalMs.toFixed(3)} ms (Trace ${c.ssilvbTraceMs.toFixed(3)}) | ` +
          `PrePass ${c.prePassMs.toFixed(3)} / Scene ${c.scenePassMs.toFixed(3)} | ` +
          `Total GPU: ${c.totalPassMs.toFixed(3)} ms | Delta vs default: ${c.deltaVsDefaultPassMs >= 0 ? '+' : ''}${c.deltaVsDefaultPassMs.toFixed(3)} ms`,
      );
    }
  }

  if (report.quality) {
    const q = report.quality;
    console.log(
      `\n--- 5. Foundry 3D Direct Linear HDR SSILVB (RGBA16F) vs ${q.referenceConfig.frames}-frame Uniform Converged References ---`,
    );
    for (const [tag, blk] of [
      [
        `Matched 2x4 Ref (${q.referenceConfig.matchedRefSamplesPerPx} taps/px)`,
        q.directLinearHdrSsilvb.vsMatched2x4Ref,
      ],
      [
        `High-Ray 4x8 Ref (${q.referenceConfig.highRayRefSamplesPerPx} taps/px)`,
        q.directLinearHdrSsilvb.vsHighRay4x8Ref,
      ],
    ]) {
      const raw = blk.raw1Frame;
      const live = blk.liveSsilvb;
      console.log(`  [${tag}]`);
      console.log(
        `    Raw 1-frame (2x4, a=1.0): PSNR_lin=${raw.linear.psnrDb.toFixed(2)} dB, PSNR_srgb=${raw.srgb.psnrDb.toFixed(2)} dB, ` +
          `SSIM_srgb=${raw.ssimSrgb.toFixed(4)}, bias=${raw.linear.biasPct.toFixed(2)}%, ` +
          `PSD_lin(L/M/H)=${raw.psd2dLinear.lowBandPct.toFixed(1)}%/${raw.psd2dLinear.midBandPct.toFixed(1)}%/${raw.psd2dLinear.highBandPct.toFixed(1)}%`,
      );
      console.log(
        `    Live SSILVB (2x4, a=0.12): PSNR_lin=${live.linear.psnrDb.toFixed(2)} dB, PSNR_srgb=${live.srgb.psnrDb.toFixed(2)} dB, ` +
          `SSIM_srgb=${live.ssimSrgb.toFixed(4)}, bias=${live.linear.biasPct.toFixed(2)}%, ` +
          `PSD_lin(L/M/H)=${live.psd2dLinear.lowBandPct.toFixed(1)}%/${live.psd2dLinear.midBandPct.toFixed(1)}%/${live.psd2dLinear.highBandPct.toFixed(1)}%`,
      );
      console.log(
        `    Temporal Gain: +${blk.temporalPsnrGainDb.toFixed(2)} dB (${blk.temporalMseReductionX}x linear MSE reduction)`,
      );
    }

    console.log('\n--- 6. 64-Frame Stationary Shimmer Std-Dev ---');
    const sh = q.stationaryShimmer64;
    for (const [name, s] of [
      ['Direct SSILVB RGBA16F (SMAA)  ', sh.directSsilvbRtSmaa],
      ['Direct SSILVB RGBA16F (TAAU75)', sh.directSsilvbRtTaau075],
      ["Full-Res 'gi' Iso (Post OFF)  ", sh.isolatedGiSwapchainNeutral],
      ['Full PBR SMAA (GI ON)         ', sh.fullPbrSmaa],
      ['Full PBR TAAU75 (GI ON)       ', sh.fullPbrTaau075GiOn],
      ['Full PBR TAAU75 (GI OFF)      ', sh.fullPbrTaau075GiOff],
    ]) {
      console.log(
        `  ${name}: meanPxStd=${s.meanPixelStd255.toFixed(3)}/255 (${s.meanPixelStd01.toFixed(5)}), ` +
          `p95=${s.p95PixelStd255.toFixed(3)}/255, frameMeanStd=${s.frameMeanStd01.toFixed(6)}`,
      );
    }

    if (q.taau1080p64) {
      console.log('\n--- 6b. 1080p TAAU 0.75x Edge-Masked Shimmer (64 frames, stationary + live actors) ---');
      for (const [name, s] of [
        ['1080p Stationary GI ON  ', q.taau1080p64.stationaryGiOn],
        ['1080p Stationary GI OFF ', q.taau1080p64.stationaryGiOff],
        ['1080p Dynamic    GI ON  ', q.taau1080p64.dynamicActorsGiOn],
        ['1080p Dynamic    GI OFF ', q.taau1080p64.dynamicActorsGiOff],
      ]) {
        console.log(
          `  ${name}: mean=${s.meanPixelStd255.toFixed(3)}/255, edgeMean=${s.edgeMeanPixelStd255.toFixed(3)}/255, ` +
            `edgeP95=${s.edgeP95PixelStd255.toFixed(3)}/255, flatMean=${s.flatMeanPixelStd255.toFixed(3)}/255 (edges=${s.edgePixelCount})`,
        );
      }
    }

    console.log('\n--- 7. Multi-Frame Camera-Orbit & >20m Cut Convergence (Exact Frame Index) ---');
    for (const [label, oc] of [
      ['Direct SSILVB SMAA  ', q.orbitAndCutConvergence.directSsilvbSmaa],
      ['Direct SSILVB TAAU75', q.orbitAndCutConvergence.directSsilvbTaau075],
      ['Full PBR SMAA       ', q.orbitAndCutConvergence.fullPbrSmaa],
      ['Full PBR TAAU75     ', q.orbitAndCutConvergence.fullPbrTaau075],
    ]) {
      const orbitStr = oc.orbitCurve.map((p) => `t${p.frame}:${p.psnrDb}dB`).join(' ');
      const cutStr = oc.cutCurve.map((p) => `t${p.frame}:${p.psnrDb}dB`).join(' ');
      console.log(`  [${label}] Orbit -> ${orbitStr}`);
      console.log(`  [${label}] Cut   -> ${cutStr}`);
    }
  }
  console.log(
    '=============================================================================================\n',
  );
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(
      'Usage: node scripts/bench-ssilvb-gpu.mjs [--json] [--perf-only] [--quality-only] ' +
        '[--runs 3] [--frames 96] [--warmup 24] [--ref-frames 192] [--port 0] [--url <url>] [--out <path>]',
    );
    return;
  }
  const resolvedPort = opts.url ? opts.port : opts.port || (await findFreePort());
  const baseUrl = opts.url ?? `http://127.0.0.1:${resolvedPort}`;
  const server = opts.url ? null : startSandboxServer(resolvedPort);

  try {
    if (server) {
      await waitForHttp(baseUrl, 45_000, server.getOutput);
    }

    const isWindows = process.platform === 'win32';
    const isDarwin = process.platform === 'darwin';
    const gpuLaunchArgs = isWindows
      ? ['--use-angle=d3d11']
      : isDarwin
        ? ['--use-angle=metal']
        : ['--use-angle=vulkan', '--enable-features=Vulkan', '--no-sandbox'];
    const browser = await chromium.launch({
      headless: true,
      args: [
        '--headless=new',
        '--enable-unsafe-webgpu',
        '--ignore-gpu-blocklist',
        '--disable-dawn-features=timestamp_quantization',
        '--disable-frame-rate-limit',
        '--disable-gpu-vsync',
        '--autoplay-policy=no-user-gesture-required',
        '--disable-background-timer-throttling',
        '--disable-renderer-backgrounding',
        '--disable-backgrounding-occluded-windows',
        '--disable-features=LocalNetworkAccessChecks',
        ...gpuLaunchArgs,
      ],
    });

    try {
      const perf = opts.qualityOnly ? null : await runPerfSuite(browser, baseUrl, opts);
      const quality = opts.perfOnly ? null : await runQualitySuite(browser, baseUrl, opts);
      const firstPerfSummary = perf?.high60hzResolutions?.[0]?.giOn ?? null;
      const report = {
        timestampUtc: new Date().toISOString(),
        platform: process.platform,
        adapterProfile: firstPerfSummary?.adapterProfile ?? quality?.adapterProfile ?? null,
        formats: {
          prevHdrFormat: firstPerfSummary?.prevHdrFormat ?? quality?.taau1080p64?.prevHdrFormat ?? null,
          taaFormat: firstPerfSummary?.taaFormat ?? quality?.taau1080p64?.taaFormat ?? null,
        },
        options: {
          runs: opts.runs,
          frames: opts.frames,
          warmup: opts.warmup,
          refFrames: opts.refFrames,
        },
        perf,
        quality,
      };

      if (opts.out) {
        const outPath = path.resolve(REPO_ROOT, opts.out);
        fs.mkdirSync(path.dirname(outPath), { recursive: true });
        fs.writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
      }

      if (opts.json) {
        console.log(JSON.stringify(report, null, 2));
      } else {
        printHumanSummary(report);
      }

      const allErrors = [...(report.perf?.errors ?? []), ...(report.quality?.errors ?? [])];
      if (allErrors.length > 0) {
        console.error('[bench-ssilvb-gpu] Runtime errors encountered:', allErrors);
        process.exitCode = 1;
      }
    } finally {
      await browser.close();
    }
  } finally {
    server?.stop();
  }
}

const isEntrypoint =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);
if (isEntrypoint) {
  main().catch((err) => {
    console.error(
      `[bench-ssilvb-gpu] Fatal error: ${err instanceof Error ? err.stack || err.message : String(err)}`,
    );
    process.exit(1);
  });
}
