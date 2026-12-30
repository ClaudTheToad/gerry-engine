import { deflateSync, inflateSync } from 'node:zlib';
import type { PlaywrightPageLike } from './live-session.js';

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    c = CRC_TABLE[(c ^ bytes[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

export interface DecodedRgbaImage {
  readonly width: number;
  readonly height: number;
  readonly rgba: Uint8ClampedArray;
}

/**
 * Pure-Node PNG decoder supporting 8-bit non-interlaced PNGs (Gray, RGB, Palette, Gray+Alpha, RGBA).
 */
export function decodePngPureNode(pngBytes: Uint8Array): DecodedRgbaImage {
  const buf = Buffer.from(pngBytes.buffer, pngBytes.byteOffset, pngBytes.byteLength);
  if (buf.length < 33 || !buf.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new Error('Invalid PNG signature.');
  }

  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  let palette: Buffer | null = null;
  let trns: Buffer | null = null;
  const idatChunks: Buffer[] = [];

  while (offset + 12 <= buf.length) {
    const length = buf.readUInt32BE(offset);
    const type = buf.toString('ascii', offset + 4, offset + 8);
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > buf.length) {
      throw new Error(`Truncated PNG chunk '${type}'.`);
    }
    const data = buf.subarray(dataStart, dataEnd);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8] ?? 0;
      colorType = data[9] ?? 0;
      interlace = data[12] ?? 0;
    } else if (type === 'PLTE') {
      palette = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idatChunks.push(data);
    } else if (type === 'IEND') {
      break;
    }
    offset = dataEnd + 4;
  }

  if (width <= 0 || height <= 0 || bitDepth !== 8 || interlace !== 0) {
    throw new Error(
      `Unsupported PNG format (width=${width}, height=${height}, bitDepth=${bitDepth}, interlace=${interlace}).`,
    );
  }
  if (
    colorType !== 0 &&
    colorType !== 2 &&
    colorType !== 3 &&
    colorType !== 4 &&
    colorType !== 6
  ) {
    throw new Error(`Unsupported PNG colorType ${colorType}.`);
  }
  if (colorType === 3 && !palette) {
    throw new Error('Indexed-color PNG missing required PLTE chunk.');
  }
  if (idatChunks.length === 0) {
    throw new Error('PNG missing IDAT image data.');
  }

  const channels =
    colorType === 0 ? 1 : colorType === 2 ? 3 : colorType === 3 ? 1 : colorType === 4 ? 2 : 4;
  const bpp = channels;
  const stride = width * bpp;
  const raw = inflateSync(Buffer.concat(idatChunks));
  const expectedMinBytes = height * (stride + 1);
  if (raw.length < expectedMinBytes) {
    throw new Error(`Corrupt PNG IDAT length (${raw.length} < ${expectedMinBytes}).`);
  }

  const unfiltered = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const srcRow = y * (stride + 1);
    const filter = raw[srcRow]!;
    const dstRow = y * stride;
    for (let x = 0; x < stride; x++) {
      const val = raw[srcRow + 1 + x]!;
      const left = x >= bpp ? unfiltered[dstRow + x - bpp]! : 0;
      const up = y > 0 ? unfiltered[(y - 1) * stride + x]! : 0;
      const upLeft = y > 0 && x >= bpp ? unfiltered[(y - 1) * stride + x - bpp]! : 0;
      let recon = val;
      if (filter === 1) recon = (val + left) & 0xff;
      else if (filter === 2) recon = (val + up) & 0xff;
      else if (filter === 3) recon = (val + ((left + up) >> 1)) & 0xff;
      else if (filter === 4) recon = (val + paethPredictor(left, up, upLeft)) & 0xff;
      else if (filter !== 0) {
        throw new Error(`Unsupported PNG scanline filter ${filter}.`);
      }
      unfiltered[dstRow + x] = recon;
    }
  }

  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    const dst = i * 4;
    if (colorType === 6) {
      const src = i * 4;
      rgba[dst] = unfiltered[src]!;
      rgba[dst + 1] = unfiltered[src + 1]!;
      rgba[dst + 2] = unfiltered[src + 2]!;
      rgba[dst + 3] = unfiltered[src + 3]!;
    } else if (colorType === 2) {
      const src = i * 3;
      rgba[dst] = unfiltered[src]!;
      rgba[dst + 1] = unfiltered[src + 1]!;
      rgba[dst + 2] = unfiltered[src + 2]!;
      rgba[dst + 3] = 255;
    } else if (colorType === 0) {
      const g = unfiltered[i]!;
      rgba[dst] = g;
      rgba[dst + 1] = g;
      rgba[dst + 2] = g;
      rgba[dst + 3] = 255;
    } else if (colorType === 4) {
      const src = i * 2;
      const g = unfiltered[src]!;
      rgba[dst] = g;
      rgba[dst + 1] = g;
      rgba[dst + 2] = g;
      rgba[dst + 3] = unfiltered[src + 1]!;
    } else if (colorType === 3) {
      const idx = unfiltered[i]!;
      const pOff = idx * 3;
      rgba[dst] = palette && pOff + 2 < palette.length ? palette[pOff]! : 0;
      rgba[dst + 1] = palette && pOff + 2 < palette.length ? palette[pOff + 1]! : 0;
      rgba[dst + 2] = palette && pOff + 2 < palette.length ? palette[pOff + 2]! : 0;
      rgba[dst + 3] = trns && idx < trns.length ? trns[idx]! : 255;
    }
  }

  return { width, height, rgba };
}

function makePngChunk(type: string, data: Uint8Array): Buffer {
  const chunk = Buffer.alloc(12 + data.length);
  chunk.writeUInt32BE(data.length, 0);
  chunk.write(type, 4, 4, 'ascii');
  Buffer.from(data.buffer, data.byteOffset, data.byteLength).copy(chunk, 8);
  const crc = crc32(chunk.subarray(4, 8 + data.length));
  chunk.writeUInt32BE(crc, 8 + data.length);
  return chunk;
}

/**
 * Pure-Node RGBA PNG encoder (colorType=6, Sub filter for fast compression).
 */
export function encodePngPureNode(
  width: number,
  height: number,
  rgba: Uint8ClampedArray | Uint8Array,
): Buffer {
  if (width <= 0 || height <= 0 || rgba.length < width * height * 4) {
    throw new Error(`Invalid RGBA buffer for ${width}x${height} PNG.`);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  const stride = width * 4;
  const raw = Buffer.alloc(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    const srcRow = y * stride;
    const dstRow = y * (stride + 1);
    raw[dstRow] = 1; // Sub filter
    for (let x = 0; x < stride; x++) {
      const left = x >= 4 ? rgba[srcRow + x - 4]! : 0;
      raw[dstRow + 1 + x] = (rgba[srcRow + x]! - left) & 0xff;
    }
  }

  const compressed = deflateSync(raw);
  return Buffer.concat([
    PNG_SIGNATURE,
    makePngChunk('IHDR', ihdr),
    makePngChunk('IDAT', compressed),
    makePngChunk('IEND', Buffer.alloc(0)),
  ]);
}

export interface FrameQualityReport {
  readonly width: number;
  readonly height: number;
  readonly meanLuma: number;
  readonly lumaStdDev: number;
  readonly minLuma: number;
  readonly maxLuma: number;
  readonly magentaFraction: number;
  readonly transparentFraction: number;
  readonly isBlack: boolean;
  readonly isFlat: boolean;
  readonly hasMagentaError: boolean;
  readonly hasTransparentHoles: boolean;
  readonly passed: boolean;
  readonly issues: readonly string[];
}

export function analyzeFrameQuality(
  rgba: Uint8ClampedArray | Uint8Array,
  width: number,
  height: number,
  options: {
    readonly magentaThreshold?: number;
    readonly transparentThreshold?: number;
    readonly minLumaStdDev?: number;
    readonly allowFlat?: boolean;
  } = {},
): FrameQualityReport {
  const pixelCount = width * height;
  if (pixelCount <= 0 || rgba.length < pixelCount * 4) {
    throw new Error(`Invalid pixel buffer for ${width}x${height} frame analysis.`);
  }

  const magentaThresh = options.magentaThreshold ?? 0.02;
  const transparentThresh = options.transparentThreshold ?? 0.05;
  const minStdDev = options.minLumaStdDev ?? 1.5;

  let sumLuma = 0;
  let sumLumaSq = 0;
  let minLuma = 255;
  let maxLuma = 0;
  let maxChannel = 0;
  let magentaPixels = 0;
  let transparentPixels = 0;

  for (let i = 0; i < pixelCount; i++) {
    const off = i * 4;
    const r = rgba[off]!;
    const g = rgba[off + 1]!;
    const b = rgba[off + 2]!;
    const a = rgba[off + 3]!;
    if (r > maxChannel) maxChannel = r;
    if (g > maxChannel) maxChannel = g;
    if (b > maxChannel) maxChannel = b;

    if (a < 245) {
      transparentPixels += 1;
    }
    if (r >= 220 && g <= 35 && b >= 220) {
      magentaPixels += 1;
    }

    const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    sumLuma += luma;
    sumLumaSq += luma * luma;
    if (luma < minLuma) minLuma = luma;
    if (luma > maxLuma) maxLuma = luma;
  }

  const meanLuma = sumLuma / pixelCount;
  const variance = Math.max(0, sumLumaSq / pixelCount - meanLuma * meanLuma);
  const lumaStdDev = Math.sqrt(variance);
  const magentaFraction = magentaPixels / pixelCount;
  const transparentFraction = transparentPixels / pixelCount;

  const isBlack = meanLuma < 2.0 && maxChannel < 8;
  const isFlat = !options.allowFlat && lumaStdDev < minStdDev;
  const hasMagentaError = magentaFraction >= magentaThresh;
  const hasTransparentHoles = transparentFraction > transparentThresh;

  const issues: string[] = [];
  if (isBlack) issues.push(`black-frame (meanLuma=${meanLuma.toFixed(2)})`);
  if (isFlat && !isBlack) issues.push(`flat-frame (lumaStdDev=${lumaStdDev.toFixed(2)})`);
  if (hasMagentaError) {
    issues.push(`magenta-shader-error (${(magentaFraction * 100).toFixed(2)}% pixels)`);
  }
  if (hasTransparentHoles) {
    issues.push(`transparent-nan-holes (${(transparentFraction * 100).toFixed(2)}% pixels)`);
  }

  return {
    width,
    height,
    meanLuma: Number(meanLuma.toFixed(3)),
    lumaStdDev: Number(lumaStdDev.toFixed(3)),
    minLuma: Number(minLuma.toFixed(3)),
    maxLuma: Number(maxLuma.toFixed(3)),
    magentaFraction: Number(magentaFraction.toFixed(6)),
    transparentFraction: Number(transparentFraction.toFixed(6)),
    isBlack,
    isFlat,
    hasMagentaError,
    hasTransparentHoles,
    passed: issues.length === 0,
    issues,
  };
}

export interface FrameDiffReport {
  readonly width: number;
  readonly height: number;
  readonly ssim: number;
  readonly mae: number;
  readonly rmse: number;
  readonly changedPixels: number;
  readonly changedFraction: number;
  readonly changedBbox: { readonly x: number; readonly y: number; readonly width: number; readonly height: number } | null;
  readonly heatmapPng: Buffer;
}

function resizeNearestRgba(
  src: DecodedRgbaImage,
  dstW: number,
  dstH: number,
): Uint8ClampedArray {
  if (src.width === dstW && src.height === dstH) {
    return src.rgba;
  }
  const out = new Uint8ClampedArray(dstW * dstH * 4);
  for (let y = 0; y < dstH; y++) {
    const sy = Math.min(src.height - 1, Math.floor((y * src.height) / dstH));
    for (let x = 0; x < dstW; x++) {
      const sx = Math.min(src.width - 1, Math.floor((x * src.width) / dstW));
      const sOff = (sy * src.width + sx) * 4;
      const dOff = (y * dstW + x) * 4;
      out[dOff] = src.rgba[sOff]!;
      out[dOff + 1] = src.rgba[sOff + 1]!;
      out[dOff + 2] = src.rgba[sOff + 2]!;
      out[dOff + 3] = src.rgba[sOff + 3]!;
    }
  }
  return out;
}

/**
 * Computes windowed 8x8 SSIM, MAE, RMSE, changed bbox, and diff heatmap PNG.
 */
export function computeWindowedSsimAndHeatmap(
  beforeImg: DecodedRgbaImage,
  afterImg: DecodedRgbaImage,
  options: { readonly channelThreshold?: number } = {},
): FrameDiffReport {
  const width = Math.min(beforeImg.width, afterImg.width);
  const height = Math.min(beforeImg.height, afterImg.height);
  const aRgba = resizeNearestRgba(beforeImg, width, height);
  const bRgba = resizeNearestRgba(afterImg, width, height);

  const thresh = options.channelThreshold ?? 12;
  const pixelCount = width * height;
  const lumaA = new Float32Array(pixelCount);
  const lumaB = new Float32Array(pixelCount);
  const heatmapRgba = new Uint8ClampedArray(pixelCount * 4);

  let sumAbsErr = 0;
  let sumSqErr = 0;
  let changedPixels = 0;
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = y * width + x;
      const off = idx * 4;
      const ar = aRgba[off]!;
      const ag = aRgba[off + 1]!;
      const ab = aRgba[off + 2]!;
      const br = bRgba[off]!;
      const bg = bRgba[off + 1]!;
      const bb = bRgba[off + 2]!;

      lumaA[idx] = 0.2126 * ar + 0.7152 * ag + 0.0722 * ab;
      lumaB[idx] = 0.2126 * br + 0.7152 * bg + 0.0722 * bb;

      const dr = Math.abs(ar - br);
      const dg = Math.abs(ag - bg);
      const db = Math.abs(ab - bb);
      const meanDelta = (dr + dg + db) / 3;
      const maxDelta = Math.max(dr, dg, db);

      sumAbsErr += meanDelta;
      sumSqErr += (dr * dr + dg * dg + db * db) / 3;

      if (maxDelta >= thresh) {
        changedPixels += 1;
        if (x < minX) minX = x;
        if (y < minY) minY = y;
        if (x > maxX) maxX = x;
        if (y > maxY) maxY = y;
        const heat = Math.min(255, Math.round(maxDelta * 1.4));
        heatmapRgba[off] = heat;
        heatmapRgba[off + 1] = Math.max(0, 255 - heat);
        heatmapRgba[off + 2] = 48;
        heatmapRgba[off + 3] = 255;
      } else {
        // Dimmed grayscale background for visual context
        const bgLuma = Math.round(lumaB[idx]! * 0.3);
        heatmapRgba[off] = bgLuma;
        heatmapRgba[off + 1] = bgLuma;
        heatmapRgba[off + 2] = bgLuma;
        heatmapRgba[off + 3] = 255;
      }
    }
  }

  // Draw crisp 1px green bbox on heatmap if changes detected
  const changedBbox =
    maxX >= minX && maxY >= minY
      ? { x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1 }
      : null;

  if (changedBbox) {
    const drawPx = (px: number, py: number) => {
      if (px < 0 || py < 0 || px >= width || py >= height) return;
      const o = (py * width + px) * 4;
      heatmapRgba[o] = 0;
      heatmapRgba[o + 1] = 255;
      heatmapRgba[o + 2] = 128;
      heatmapRgba[o + 3] = 255;
    };
    for (let x = changedBbox.x; x < changedBbox.x + changedBbox.width; x++) {
      drawPx(x, changedBbox.y);
      drawPx(x, changedBbox.y + changedBbox.height - 1);
    }
    for (let y = changedBbox.y; y < changedBbox.y + changedBbox.height; y++) {
      drawPx(changedBbox.x, y);
      drawPx(changedBbox.x + changedBbox.width - 1, y);
    }
  }

  // Windowed 8x8 SSIM (Wang et al. 2004 constants for 8-bit luminance [0..255])
  const C1 = (0.01 * 255) ** 2;
  const C2 = (0.03 * 255) ** 2;
  const winSize = 8;
  let ssimSum = 0;
  let winCount = 0;

  if (width >= winSize && height >= winSize) {
    for (let wy = 0; wy < height; wy += winSize) {
      const wh = Math.min(winSize, height - wy);
      for (let wx = 0; wx < width; wx += winSize) {
        const ww = Math.min(winSize, width - wx);
        let sumA = 0;
        let sumB = 0;
        for (let dy = 0; dy < wh; dy++) {
          const row = (wy + dy) * width + wx;
          for (let dx = 0; dx < ww; dx++) {
            sumA += lumaA[row + dx]!;
            sumB += lumaB[row + dx]!;
          }
        }
        const n = ww * wh;
        const muA = sumA / n;
        const muB = sumB / n;
        let varA = 0;
        let varB = 0;
        let covAB = 0;
        for (let dy = 0; dy < wh; dy++) {
          const row = (wy + dy) * width + wx;
          for (let dx = 0; dx < ww; dx++) {
            const da = lumaA[row + dx]! - muA;
            const db = lumaB[row + dx]! - muB;
            varA += da * da;
            varB += db * db;
            covAB += da * db;
          }
        }
        const denomN = Math.max(1, n - 1);
        varA /= denomN;
        varB /= denomN;
        covAB /= denomN;
        const num = (2 * muA * muB + C1) * (2 * covAB + C2);
        const den = (muA * muA + muB * muB + C1) * (varA + varB + C2);
        ssimSum += den > 0 ? num / den : 1;
        winCount += 1;
      }
    }
  } else {
    // Sub-8x8 tiny test images: single global window
    let sumA = 0;
    let sumB = 0;
    for (let i = 0; i < pixelCount; i++) {
      sumA += lumaA[i]!;
      sumB += lumaB[i]!;
    }
    const muA = sumA / pixelCount;
    const muB = sumB / pixelCount;
    let varA = 0;
    let varB = 0;
    let covAB = 0;
    for (let i = 0; i < pixelCount; i++) {
      const da = lumaA[i]! - muA;
      const db = lumaB[i]! - muB;
      varA += da * da;
      varB += db * db;
      covAB += da * db;
    }
    varA /= Math.max(1, pixelCount - 1);
    varB /= Math.max(1, pixelCount - 1);
    covAB /= Math.max(1, pixelCount - 1);
    const num = (2 * muA * muB + C1) * (2 * covAB + C2);
    const den = (muA * muA + muB * muB + C1) * (varA + varB + C2);
    ssimSum = den > 0 ? num / den : 1;
    winCount = 1;
  }

  return {
    width,
    height,
    ssim: Number((winCount > 0 ? ssimSum / winCount : 1).toFixed(6)),
    mae: Number((sumAbsErr / pixelCount).toFixed(4)),
    rmse: Number(Math.sqrt(sumSqErr / pixelCount).toFixed(4)),
    changedPixels,
    changedFraction: Number((changedPixels / pixelCount).toFixed(6)),
    changedBbox,
    heatmapPng: encodePngPureNode(width, height, heatmapRgba),
  };
}

export interface RoiRectInput {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly normalized?: boolean;
}

export interface RoiCropResult {
  readonly png: Buffer;
  readonly width: number;
  readonly height: number;
  readonly cropRect: { readonly x: number; readonly y: number; readonly width: number; readonly height: number };
  readonly coverageFraction: number;
}

/**
 * Crops a Region of Interest with +16% padding (`paddingRatio = 0.16` default).
 */
export function cropRoiFromImage(
  img: DecodedRgbaImage,
  roi: RoiRectInput,
  paddingRatio = 0.16,
): RoiCropResult {
  const baseX = roi.normalized ? roi.x * img.width : roi.x;
  const baseY = roi.normalized ? roi.y * img.height : roi.y;
  const baseW = roi.normalized ? roi.width * img.width : roi.width;
  const baseH = roi.normalized ? roi.height * img.height : roi.height;

  const padX = Math.max(1, Math.round(baseW * (paddingRatio * 0.5)));
  const padY = Math.max(1, Math.round(baseH * (paddingRatio * 0.5)));

  const x0 = Math.max(0, Math.floor(baseX - padX));
  const y0 = Math.max(0, Math.floor(baseY - padY));
  const x1 = Math.min(img.width, Math.ceil(baseX + baseW + padX));
  const y1 = Math.min(img.height, Math.ceil(baseY + baseH + padY));
  const outW = Math.max(1, x1 - x0);
  const outH = Math.max(1, y1 - y0);

  const outRgba = new Uint8ClampedArray(outW * outH * 4);
  for (let y = 0; y < outH; y++) {
    const srcStart = ((y0 + y) * img.width + x0) * 4;
    const dstStart = y * outW * 4;
    outRgba.set(img.rgba.subarray(srcStart, srcStart + outW * 4), dstStart);
  }

  return {
    png: encodePngPureNode(outW, outH, outRgba),
    width: outW,
    height: outH,
    cropRect: { x: x0, y: y0, width: outW, height: outH },
    coverageFraction: Number(((baseW * baseH) / (img.width * img.height)).toFixed(6)),
  };
}

// Compact 5x7 uppercase bitmap glyphs for pure-Node telemetry strip rendering
const BITMAP_FONT_3X5: Record<string, readonly number[]> = {
  '0': [0b111, 0b101, 0b101, 0b101, 0b111],
  '1': [0b010, 0b110, 0b010, 0b010, 0b111],
  '2': [0b111, 0b001, 0b111, 0b100, 0b111],
  '3': [0b111, 0b001, 0b111, 0b001, 0b111],
  '4': [0b101, 0b101, 0b111, 0b001, 0b001],
  '5': [0b111, 0b100, 0b111, 0b001, 0b111],
  '6': [0b111, 0b100, 0b111, 0b101, 0b111],
  '7': [0b111, 0b001, 0b001, 0b001, 0b001],
  '8': [0b111, 0b101, 0b111, 0b101, 0b111],
  '9': [0b111, 0b101, 0b111, 0b001, 0b111],
  A: [0b010, 0b101, 0b111, 0b101, 0b101],
  B: [0b110, 0b101, 0b110, 0b101, 0b110],
  C: [0b111, 0b100, 0b100, 0b100, 0b111],
  D: [0b110, 0b101, 0b101, 0b101, 0b110],
  E: [0b111, 0b100, 0b110, 0b100, 0b111],
  F: [0b111, 0b100, 0b110, 0b100, 0b100],
  G: [0b111, 0b100, 0b101, 0b101, 0b111],
  H: [0b101, 0b101, 0b111, 0b101, 0b101],
  I: [0b111, 0b010, 0b010, 0b010, 0b111],
  J: [0b001, 0b001, 0b001, 0b101, 0b111],
  K: [0b101, 0b101, 0b110, 0b101, 0b101],
  L: [0b100, 0b100, 0b100, 0b100, 0b111],
  M: [0b101, 0b111, 0b111, 0b101, 0b101],
  N: [0b111, 0b101, 0b101, 0b101, 0b101],
  O: [0b111, 0b101, 0b101, 0b101, 0b111],
  P: [0b111, 0b101, 0b111, 0b100, 0b100],
  Q: [0b111, 0b101, 0b101, 0b111, 0b001],
  R: [0b111, 0b101, 0b110, 0b101, 0b101],
  S: [0b111, 0b100, 0b111, 0b001, 0b111],
  T: [0b111, 0b010, 0b010, 0b010, 0b010],
  U: [0b101, 0b101, 0b101, 0b101, 0b111],
  V: [0b101, 0b101, 0b101, 0b101, 0b010],
  W: [0b101, 0b101, 0b111, 0b111, 0b101],
  X: [0b101, 0b101, 0b010, 0b101, 0b101],
  Y: [0b101, 0b101, 0b010, 0b010, 0b010],
  Z: [0b111, 0b001, 0b010, 0b100, 0b111],
  '-': [0b000, 0b000, 0b111, 0b000, 0b000],
  ':': [0b000, 0b010, 0b000, 0b010, 0b000],
  '.': [0b000, 0b000, 0b000, 0b000, 0b010],
  '|': [0b010, 0b010, 0b010, 0b010, 0b010],
  '=': [0b000, 0b111, 0b000, 0b111, 0b000],
  '/': [0b001, 0b001, 0b010, 0b100, 0b100],
  _: [0b000, 0b000, 0b000, 0b000, 0b111],
  '+': [0b000, 0b010, 0b111, 0b010, 0b000],
  '%': [0b101, 0b001, 0b010, 0b100, 0b101],
  '(': [0b010, 0b100, 0b100, 0b100, 0b010],
  ')': [0b010, 0b001, 0b001, 0b001, 0b010],
  ' ': [0b000, 0b000, 0b000, 0b000, 0b000],
};

function drawBitmapText(
  rgba: Uint8ClampedArray,
  canvasW: number,
  canvasH: number,
  text: string,
  startX: number,
  startY: number,
  scale = 2,
  color: readonly [number, number, number] = [235, 245, 255],
): void {
  const upper = text.toUpperCase();
  let cursorX = startX;
  for (const ch of upper) {
    if (cursorX + 3 * scale >= canvasW) break;
    const glyph = BITMAP_FONT_3X5[ch] ?? BITMAP_FONT_3X5[' ']!;
    for (let gy = 0; gy < 5; gy++) {
      const rowBits = glyph[gy]!;
      for (let gx = 0; gx < 3; gx++) {
        if ((rowBits & (1 << (2 - gx))) === 0) continue;
        for (let sy = 0; sy < scale; sy++) {
          for (let sx = 0; sx < scale; sx++) {
            const px = cursorX + gx * scale + sx;
            const py = startY + gy * scale + sy;
            if (px < 0 || py < 0 || px >= canvasW || py >= canvasH) continue;
            const off = (py * canvasW + px) * 4;
            rgba[off] = color[0];
            rgba[off + 1] = color[1];
            rgba[off + 2] = color[2];
            rgba[off + 3] = 255;
          }
        }
      }
    }
    cursorX += 4 * scale;
  }
}

export interface ContactSheetTile {
  readonly png: Uint8Array;
  readonly label?: string;
  readonly telemetryLine?: string;
}

export interface ContactSheetOptions {
  readonly columns?: 3 | 4;
  readonly cellWidth?: number;
  readonly cellHeight?: number;
  readonly headerText?: string;
}

export interface ContactSheetResult {
  readonly png: Buffer;
  readonly width: number;
  readonly height: number;
  readonly columns: number;
  readonly rows: number;
  readonly tileCount: number;
  readonly backend: 'playwright-offscreencanvas' | 'pure-node';
}

/**
 * Zero-native-dep visual compositor backed by an isolated `about:blank` Playwright helper page
 * (`OffscreenCanvas` / `createImageBitmap` / `fillText`) with a pure-Node PNG fallback.
 */
export class Compositor {
  private readonly getHelperPage?: () => Promise<PlaywrightPageLike | null>;

  public constructor(options: {
    readonly getHelperPage?: () => Promise<PlaywrightPageLike | null>;
  } = {}) {
    this.getHelperPage = options.getHelperPage;
  }

  private async tryGetHelperPage(): Promise<PlaywrightPageLike | null> {
    if (!this.getHelperPage) return null;
    try {
      return await this.getHelperPage();
    } catch {
      return null;
    }
  }

  public async decodePng(pngBytes: Uint8Array): Promise<DecodedRgbaImage> {
    try {
      return decodePngPureNode(pngBytes);
    } catch {
      // Fallback to Playwright helper for non-8-bit/interlaced PNGs when pure-Node skips them
    }
    const helper = await this.tryGetHelperPage();
    if (helper) {
      try {
        const b64 = Buffer.from(pngBytes.buffer, pngBytes.byteOffset, pngBytes.byteLength).toString(
          'base64',
        );
        const decoded = await helper.evaluate(async (pngB64) => {
          const bin = atob(pngB64);
          const arr = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
          const blob = new Blob([arr], { type: 'image/png' });
          const bmp = await createImageBitmap(blob);
          const canvas = new OffscreenCanvas(bmp.width, bmp.height);
          const ctx = canvas.getContext('2d');
          if (!ctx) throw new Error('2d context unavailable');
          ctx.drawImage(bmp, 0, 0);
          bmp.close();
          const imgData = ctx.getImageData(0, 0, canvas.width, canvas.height);
          const u8 = new Uint8Array(imgData.data.buffer, imgData.data.byteOffset, imgData.data.byteLength);
          let outBin = '';
          const chunk = 8192;
          for (let i = 0; i < u8.length; i += chunk) {
            outBin += String.fromCharCode(...u8.subarray(i, i + chunk));
          }
          return {
            width: canvas.width,
            height: canvas.height,
            rgbaB64: btoa(outBin),
          };
        }, b64);
        const buf = Buffer.from(decoded.rgbaB64, 'base64');
        return {
          width: decoded.width,
          height: decoded.height,
          rgba: new Uint8ClampedArray(buf.buffer, buf.byteOffset, buf.byteLength),
        };
      } catch {
        // fallback cleanly to pure-Node error
      }
    }
    return decodePngPureNode(pngBytes);
  }

  public async analyzePng(
    pngBytes: Uint8Array,
    options?: Parameters<typeof analyzeFrameQuality>[3],
  ): Promise<FrameQualityReport> {
    const img = await this.decodePng(pngBytes);
    return analyzeFrameQuality(img.rgba, img.width, img.height, options);
  }

  public async diffPngs(
    beforePng: Uint8Array,
    afterPng: Uint8Array,
    options: { readonly channelThreshold?: number } = {},
  ): Promise<FrameDiffReport> {
    const [a, b] = await Promise.all([this.decodePng(beforePng), this.decodePng(afterPng)]);
    return computeWindowedSsimAndHeatmap(a, b, options);
  }

  public async cropRoi(
    pngBytes: Uint8Array,
    roi: RoiRectInput,
    paddingRatio = 0.16,
  ): Promise<RoiCropResult> {
    const img = await this.decodePng(pngBytes);
    return cropRoiFromImage(img, roi, paddingRatio);
  }

  public async buildContactSheet(
    tiles: readonly ContactSheetTile[],
    options: ContactSheetOptions = {},
  ): Promise<ContactSheetResult> {
    if (tiles.length === 0) {
      throw new Error('Cannot build contact sheet from 0 tiles.');
    }
    const cols: 3 | 4 = options.columns ?? (tiles.length > 6 ? 4 : 3);
    const rows = Math.ceil(tiles.length / cols);
    const cellW = options.cellWidth ?? 384;
    const cellH = options.cellHeight ?? 216;
    const headerH = options.headerText ? 28 : 0;
    const tileLabelH = 22;
    const gap = 4;
    const totalW = cols * cellW + (cols + 1) * gap;
    const totalH = headerH + rows * (cellH + tileLabelH) + (rows + 1) * gap;

    const helper = await this.tryGetHelperPage();
    if (helper) {
      try {
        const serializedTiles = tiles.map((t) => ({
          b64: Buffer.from(t.png.buffer, t.png.byteOffset, t.png.byteLength).toString('base64'),
          label: t.label ?? '',
          telemetryLine: t.telemetryLine ?? '',
        }));
        const outB64 = await helper.evaluate(
          async (args) => {
            const canvas = new OffscreenCanvas(args.totalW, args.totalH);
            const ctx = canvas.getContext('2d');
            if (!ctx) throw new Error('OffscreenCanvas 2d unavailable');
            ctx.fillStyle = '#0e1116';
            ctx.fillRect(0, 0, args.totalW, args.totalH);

            if (args.headerH > 0) {
              ctx.fillStyle = '#18202c';
              ctx.fillRect(0, 0, args.totalW, args.headerH);
              ctx.fillStyle = '#e2edf8';
              ctx.font = 'bold 13px monospace';
              ctx.fillText(args.headerText, 10, 19);
            }

            for (let i = 0; i < args.tiles.length; i++) {
              const t = args.tiles[i]!;
              const col = i % args.cols;
              const row = Math.floor(i / args.cols);
              const x = args.gap + col * (args.cellW + args.gap);
              const y = args.headerH + args.gap + row * (args.cellH + args.tileLabelH + args.gap);

              const bin = atob(t.b64);
              const bytes = new Uint8Array(bin.length);
              for (let k = 0; k < bin.length; k++) bytes[k] = bin.charCodeAt(k);
              const bmp = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
              ctx.drawImage(bmp, x, y, args.cellW, args.cellH);
              bmp.close();

              ctx.fillStyle = '#121821';
              ctx.fillRect(x, y + args.cellH, args.cellW, args.tileLabelH);
              ctx.fillStyle = '#c8d6e5';
              ctx.font = '11px monospace';
              const strip = [t.label, t.telemetryLine].filter(Boolean).join(' | ');
              ctx.fillText(strip.slice(0, 64), x + 6, y + args.cellH + 15);
            }

            const blob = await canvas.convertToBlob({ type: 'image/png' });
            const ab = await blob.arrayBuffer();
            const u8 = new Uint8Array(ab);
            let outBin = '';
            const chunk = 8192;
            for (let i = 0; i < u8.length; i += chunk) {
              outBin += String.fromCharCode(...u8.subarray(i, i + chunk));
            }
            return btoa(outBin);
          },
          {
            tiles: serializedTiles,
            cols,
            cellW,
            cellH,
            headerH,
            tileLabelH,
            gap,
            totalW,
            totalH,
            headerText: options.headerText ?? '',
          },
        );
        return {
          png: Buffer.from(outB64, 'base64'),
          width: totalW,
          height: totalH,
          columns: cols,
          rows,
          tileCount: tiles.length,
          backend: 'playwright-offscreencanvas',
        };
      } catch {
        // fallback cleanly to pure-Node compositor
      }
    }

    const canvasRgba = new Uint8ClampedArray(totalW * totalH * 4);
    // Dark background (#0e1116)
    for (let i = 0; i < totalW * totalH; i++) {
      const o = i * 4;
      canvasRgba[o] = 14;
      canvasRgba[o + 1] = 17;
      canvasRgba[o + 2] = 22;
      canvasRgba[o + 3] = 255;
    }

    if (headerH > 0 && options.headerText) {
      for (let y = 0; y < headerH; y++) {
        for (let x = 0; x < totalW; x++) {
          const o = (y * totalW + x) * 4;
          canvasRgba[o] = 24;
          canvasRgba[o + 1] = 32;
          canvasRgba[o + 2] = 44;
          canvasRgba[o + 3] = 255;
        }
      }
      drawBitmapText(canvasRgba, totalW, totalH, options.headerText, 8, 9, 2, [226, 237, 248]);
    }

    for (let i = 0; i < tiles.length; i++) {
      const t = tiles[i]!;
      const decoded = decodePngPureNode(t.png);
      const resized = resizeNearestRgba(decoded, cellW, cellH);
      const col = i % cols;
      const row = Math.floor(i / cols);
      const baseX = gap + col * (cellW + gap);
      const baseY = headerH + gap + row * (cellH + tileLabelH + gap);

      for (let y = 0; y < cellH; y++) {
        const srcOff = y * cellW * 4;
        const dstOff = ((baseY + y) * totalW + baseX) * 4;
        canvasRgba.set(resized.subarray(srcOff, srcOff + cellW * 4), dstOff);
      }

      for (let y = cellH; y < cellH + tileLabelH; y++) {
        for (let x = 0; x < cellW; x++) {
          const o = ((baseY + y) * totalW + (baseX + x)) * 4;
          canvasRgba[o] = 18;
          canvasRgba[o + 1] = 24;
          canvasRgba[o + 2] = 33;
          canvasRgba[o + 3] = 255;
        }
      }
      const strip = [t.label, t.telemetryLine].filter(Boolean).join(' | ');
      if (strip) {
        drawBitmapText(canvasRgba, totalW, totalH, strip, baseX + 6, baseY + cellH + 6, 2, [200, 214, 229]);
      }
    }

    return {
      png: encodePngPureNode(totalW, totalH, canvasRgba),
      width: totalW,
      height: totalH,
      columns: cols,
      rows,
      tileCount: tiles.length,
      backend: 'pure-node',
    };
  }
}
