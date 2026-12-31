import { inflateSync } from 'node:zlib';

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export interface DecodedPngRgba {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8Array;
}

export interface LookdevScreenshotStats {
  readonly width: number;
  readonly height: number;
  readonly meanLuma: number;
  readonly nonBlackRatio: number;
  readonly nonClippedRatio: number;
  readonly uniqueBucketColors: number;
  readonly diffPixelsVsPrev: number;
}

export interface VfxScreenshotStats {
  readonly width: number;
  readonly height: number;
  readonly meanLuma: number;
  readonly nonBlackRatio: number;
  readonly diffPixelsVsPrev: number;
  readonly centerDiffPixels: number;
  readonly centerLumaDelta: number;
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

/**
 * Decodes an 8-bit non-interlaced RGB (colorType 2) or RGBA (colorType 6) PNG buffer
 * into tightly packed RGBA bytes without invoking a browser main-thread canvas.
 */
export function decodePngRgba(pngBuffer: Buffer): DecodedPngRgba {
  if (pngBuffer.byteLength < 8 || !pngBuffer.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new Error('Invalid PNG signature.');
  }

  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let sawIhdr = false;
  let sawIend = false;
  const idatChunks: Buffer[] = [];

  let offset = 8;
  while (offset + 12 <= pngBuffer.byteLength) {
    const length = pngBuffer.readUInt32BE(offset);
    const type = pngBuffer.toString('ascii', offset + 4, offset + 8);
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > pngBuffer.byteLength) {
      throw new Error(`Truncated PNG chunk '${type}'.`);
    }
    const chunkData = pngBuffer.subarray(dataStart, dataEnd);
    offset = dataEnd + 4;

    if (type === 'IHDR') {
      if (length !== 13) {
        throw new Error(`Invalid IHDR length ${length}.`);
      }
      width = chunkData.readUInt32BE(0);
      height = chunkData.readUInt32BE(4);
      bitDepth = chunkData[8]!;
      colorType = chunkData[9]!;
      const compression = chunkData[10]!;
      const filterMethod = chunkData[11]!;
      const interlace = chunkData[12]!;
      if (width === 0 || height === 0) {
        throw new Error(`Invalid PNG dimensions ${width}x${height}.`);
      }
      if (bitDepth !== 8 || (colorType !== 2 && colorType !== 6)) {
        throw new Error(
          `Unsupported PNG format (bitDepth=${bitDepth}, colorType=${colorType}); expected 8-bit RGB/RGBA.`,
        );
      }
      if (compression !== 0 || filterMethod !== 0 || interlace !== 0) {
        throw new Error(
          `Unsupported PNG encoding (compression=${compression}, filter=${filterMethod}, interlace=${interlace}).`,
        );
      }
      sawIhdr = true;
    } else if (type === 'IDAT') {
      idatChunks.push(chunkData);
    } else if (type === 'IEND') {
      sawIend = true;
      break;
    }
  }

  if (!sawIhdr || !sawIend || idatChunks.length === 0) {
    throw new Error('Incomplete PNG stream (missing IHDR, IDAT, or IEND).');
  }

  const bpp = colorType === 6 ? 4 : 3;
  const stride = width * bpp;
  const raw = inflateSync(Buffer.concat(idatChunks));
  const expectedRawLen = height * (1 + stride);
  if (raw.byteLength < expectedRawLen) {
    throw new Error(
      `Decompressed PNG payload too short: got ${raw.byteLength}, expected ${expectedRawLen}.`,
    );
  }

  const rgba = new Uint8Array(width * height * 4);
  let prevRow = new Uint8Array(stride);
  let currRow = new Uint8Array(stride);

  for (let y = 0; y < height; y++) {
    const rowStart = y * (1 + stride);
    const filter = raw[rowStart]!;
    const scanStart = rowStart + 1;

    switch (filter) {
      case 0:
        for (let i = 0; i < stride; i++) {
          currRow[i] = raw[scanStart + i]!;
        }
        break;
      case 1:
        for (let i = 0; i < stride; i++) {
          const left = i >= bpp ? currRow[i - bpp]! : 0;
          currRow[i] = (raw[scanStart + i]! + left) & 0xff;
        }
        break;
      case 2:
        for (let i = 0; i < stride; i++) {
          currRow[i] = (raw[scanStart + i]! + prevRow[i]!) & 0xff;
        }
        break;
      case 3:
        for (let i = 0; i < stride; i++) {
          const left = i >= bpp ? currRow[i - bpp]! : 0;
          const up = prevRow[i]!;
          currRow[i] = (raw[scanStart + i]! + ((left + up) >> 1)) & 0xff;
        }
        break;
      case 4:
        for (let i = 0; i < stride; i++) {
          const left = i >= bpp ? currRow[i - bpp]! : 0;
          const up = prevRow[i]!;
          const upLeft = i >= bpp ? prevRow[i - bpp]! : 0;
          currRow[i] = (raw[scanStart + i]! + paethPredictor(left, up, upLeft)) & 0xff;
        }
        break;
      default:
        throw new Error(`Unsupported PNG scanline filter ${filter} at row ${y}.`);
    }

    const outOffset = y * width * 4;
    if (bpp === 4) {
      rgba.set(currRow, outOffset);
    } else {
      for (let x = 0; x < width; x++) {
        const src = x * 3;
        const dst = outOffset + x * 4;
        rgba[dst] = currRow[src]!;
        rgba[dst + 1] = currRow[src + 1]!;
        rgba[dst + 2] = currRow[src + 2]!;
        rgba[dst + 3] = 255;
      }
    }

    const swap = prevRow;
    prevRow = currRow;
    currRow = swap;
  }

  return { width, height, data: rgba };
}

export function analyzeLookdevScreenshot(
  pngCurrent: Buffer,
  pngPrevious?: Buffer,
): LookdevScreenshotStats {
  const imgA = decodePngRgba(pngCurrent);
  const imgB = pngPrevious ? decodePngRgba(pngPrevious) : null;
  if (imgB && (imgB.width !== imgA.width || imgB.height !== imgA.height)) {
    throw new Error(
      `Screenshot dimension mismatch: current ${imgA.width}x${imgA.height} vs previous ${imgB.width}x${imgB.height}.`,
    );
  }

  const dataA = imgA.data;
  const dataB = imgB?.data ?? null;
  const total = imgA.width * imgA.height;

  let lumaSum = 0;
  let nonBlack = 0;
  let nonClipped = 0;
  let diffPixels = 0;
  let uniqueBuckets = 0;
  const seenBuckets = new Uint8Array(4096);

  for (let i = 0; i < dataA.length; i += 4) {
    const r = dataA[i]!;
    const g = dataA[i + 1]!;
    const b = dataA[i + 2]!;
    const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    lumaSum += luma;
    if (luma > 4) nonBlack += 1;
    if (luma < 252) nonClipped += 1;

    const bucket = ((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4);
    if (seenBuckets[bucket] === 0) {
      seenBuckets[bucket] = 1;
      uniqueBuckets += 1;
    }

    if (dataB) {
      const dr = Math.abs(r - dataB[i]!);
      const dg = Math.abs(g - dataB[i + 1]!);
      const db = Math.abs(b - dataB[i + 2]!);
      if (dr + dg + db > 18) diffPixels += 1;
    }
  }

  return {
    width: imgA.width,
    height: imgA.height,
    meanLuma: lumaSum / Math.max(1, total),
    nonBlackRatio: nonBlack / Math.max(1, total),
    nonClippedRatio: nonClipped / Math.max(1, total),
    uniqueBucketColors: uniqueBuckets,
    diffPixelsVsPrev: diffPixels,
  };
}

export function analyzeVfxScreenshot(
  pngCurrent: Buffer,
  pngPrevious?: Buffer,
): VfxScreenshotStats {
  const imgA = decodePngRgba(pngCurrent);
  const imgB = pngPrevious ? decodePngRgba(pngPrevious) : null;
  if (imgB && (imgB.width !== imgA.width || imgB.height !== imgA.height)) {
    throw new Error(
      `Screenshot dimension mismatch: current ${imgA.width}x${imgA.height} vs previous ${imgB.width}x${imgB.height}.`,
    );
  }

  const dataA = imgA.data;
  const dataB = imgB?.data ?? null;
  const w = imgA.width;
  const h = imgA.height;
  const total = w * h;
  const cx0 = Math.floor(w * 0.36);
  const cx1 = Math.ceil(w * 0.64);
  const cy0 = Math.floor(h * 0.30);
  const cy1 = Math.ceil(h * 0.64);

  let lumaSum = 0;
  let nonBlack = 0;
  let diffPixels = 0;
  let centerDiffPixels = 0;
  let centerLumaSumA = 0;
  let centerLumaSumB = 0;
  let centerCount = 0;

  for (let y = 0; y < h; y++) {
    const inCy = y >= cy0 && y < cy1;
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      const r = dataA[i]!;
      const g = dataA[i + 1]!;
      const b = dataA[i + 2]!;
      const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      lumaSum += luma;
      if (luma > 4) nonBlack += 1;

      const inCenter = inCy && x >= cx0 && x < cx1;
      if (inCenter) {
        centerLumaSumA += luma;
        centerCount += 1;
      }
      if (dataB) {
        const rb = dataB[i]!;
        const gb = dataB[i + 1]!;
        const bb = dataB[i + 2]!;
        const dr = Math.abs(r - rb);
        const dg = Math.abs(g - gb);
        const db = Math.abs(b - bb);
        if (dr + dg + db > 18) {
          diffPixels += 1;
          if (inCenter) centerDiffPixels += 1;
        }
        if (inCenter) {
          centerLumaSumB += 0.2126 * rb + 0.7152 * gb + 0.0722 * bb;
        }
      }
    }
  }

  return {
    width: w,
    height: h,
    meanLuma: lumaSum / Math.max(1, total),
    nonBlackRatio: nonBlack / Math.max(1, total),
    diffPixelsVsPrev: diffPixels,
    centerDiffPixels,
    centerLumaDelta: (centerLumaSumA - centerLumaSumB) / Math.max(1, centerCount),
  };
}
