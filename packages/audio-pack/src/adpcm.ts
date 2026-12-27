export const IMA_ADPCM_BLOCK_FRAMES = 64;
export const IMA_ADPCM_BLOCK_BYTES = 36;

export const IMA_STEP_TABLE = new Int32Array([
  7, 8, 9, 10, 11, 12, 13, 14, 16, 17, 19, 21, 23, 25, 28, 31, 34, 37, 41, 45, 50, 55, 60, 66,
  73, 80, 88, 97, 107, 118, 130, 143, 157, 173, 190, 209, 230, 253, 279, 307, 337, 371, 408, 449,
  494, 544, 598, 658, 724, 796, 876, 963, 1060, 1166, 1282, 1411, 1552, 1707, 1878, 2066, 2272,
  2499, 2749, 3024, 3327, 3660, 4026, 4428, 4871, 5358, 5894, 6484, 7132, 7845, 8630, 9493,
  10442, 11487, 12635, 13899, 15289, 16818, 18500, 20350, 22385, 24623, 27086, 29794, 32767,
]);

export const IMA_INDEX_TABLE = new Int32Array([
  -1, -1, -1, -1, 2, 4, 6, 8, -1, -1, -1, -1, 2, 4, 6, 8,
]);

/**
 * Bit-exact port of Rust `gerry_audio_dsp::assets::encode_ima_adpcm_block_64`.
 * Encodes up to 64 mono `Int16` samples into one 36-byte block:
 * - bytes 0..2: `pred` (`i16` LE, sample 0)
 * - byte 2: initial `step_idx` (`0`)
 * - byte 3: reserved (`0`)
 * - bytes 4..36: nibbles `0..62` (samples `1..=63`), nibble `63` = `0`.
 */
export function encodeImaAdpcmBlock64(
  samples: Int16Array | ArrayLike<number>,
  srcOffset: number,
  sampleCount: number,
  dst: Uint8Array,
  dstOffset = 0,
  initialStepIdx = 0,
): number {
  dst.fill(0, dstOffset, dstOffset + IMA_ADPCM_BLOCK_BYTES);
  if (sampleCount <= 0) {
    return 0;
  }

  let pred = samples[srcOffset]! | 0;
  if (pred > 32767) pred = 32767;
  if (pred < -32768) pred = -32768;
  let stepIdx = Math.max(0, Math.min(88, initialStepIdx | 0));

  dst[dstOffset] = pred & 0xff;
  dst[dstOffset + 1] = (pred >> 8) & 0xff;
  dst[dstOffset + 2] = stepIdx;
  dst[dstOffset + 3] = 0;

  const limit = IMA_ADPCM_BLOCK_FRAMES - 1;
  for (let s = 0; s < limit; s++) {
    const target =
      s + 1 < sampleCount
        ? Math.max(-32768, Math.min(32767, samples[srcOffset + s + 1]! | 0))
        : pred;
    const step = IMA_STEP_TABLE[stepIdx]!;
    let delta = target - pred;
    let nibble = 0;
    if (delta < 0) {
      nibble |= 8;
      delta = -delta;
    }
    let diff = step >> 3;
    if (delta >= step) {
      nibble |= 4;
      delta -= step;
      diff += step;
    }
    const half = step >> 1;
    if (delta >= half) {
      nibble |= 2;
      delta -= half;
      diff += half;
    }
    const quarter = step >> 2;
    if (delta >= quarter) {
      nibble |= 1;
      diff += quarter;
    }
    if ((nibble & 8) !== 0) {
      pred = Math.max(-32768, pred - diff);
    } else {
      pred = Math.min(32767, pred + diff);
    }
    stepIdx = Math.max(0, Math.min(88, stepIdx + IMA_INDEX_TABLE[nibble]!));

    const byteIdx = dstOffset + 4 + (s >> 1);
    if ((s & 1) === 0) {
      dst[byteIdx] = (dst[byteIdx]! | (nibble & 0x0f)) & 0xff;
    } else {
      dst[byteIdx] = (dst[byteIdx]! | ((nibble & 0x0f) << 4)) & 0xff;
    }
  }
  return stepIdx;
}

/**
 * Decodes one 36-byte IMA-ADPCM channel block into 64 `i16` samples, matching Rust
 * `gerry_audio_dsp::assets::decode_ima_channel_block`.
 */
export function decodeImaAdpcmBlock64(
  bytes: Uint8Array,
  blockOffset: number,
  dst: Int16Array,
  dstOffset = 0,
): void {
  const lo = bytes[blockOffset]!;
  const hi = bytes[blockOffset + 1]!;
  let pred = ((hi << 8) | lo);
  if (pred >= 0x8000) pred -= 0x10000;
  let stepIdx = Math.max(0, Math.min(88, bytes[blockOffset + 2]!));
  dst[dstOffset] = pred;

  for (let s = 0; s < IMA_ADPCM_BLOCK_FRAMES - 1; s++) {
    const b = bytes[blockOffset + 4 + (s >> 1)]!;
    const nibble = (s & 1) === 0 ? b & 0x0f : b >> 4;
    const step = IMA_STEP_TABLE[stepIdx]!;
    let diff = step >> 3;
    if ((nibble & 1) !== 0) diff += step >> 2;
    if ((nibble & 2) !== 0) diff += step >> 1;
    if ((nibble & 4) !== 0) diff += step;
    if ((nibble & 8) !== 0) {
      pred = Math.max(-32768, pred - diff);
    } else {
      pred = Math.min(32767, pred + diff);
    }
    stepIdx = Math.max(0, Math.min(88, stepIdx + IMA_INDEX_TABLE[nibble]!));
    dst[dstOffset + s + 1] = pred;
  }
}

export function encodeImaAdpcm(channelsData: readonly Int16Array[]): {
  blocks: Uint8Array;
  sampleFrames: number;
  channels: 1 | 2;
} {
  if (channelsData.length !== 1 && channelsData.length !== 2) {
    throw new RangeError(`Expected 1 or 2 channels, got ${channelsData.length}`);
  }
  const channels = channelsData.length as 1 | 2;
  const sampleFrames = channelsData[0]!.length;
  const blockCount = Math.max(1, Math.ceil(sampleFrames / IMA_ADPCM_BLOCK_FRAMES));
  const out = new Uint8Array(blockCount * channels * IMA_ADPCM_BLOCK_BYTES);
  const stepPerCh = [0, 0];

  for (let b = 0; b < blockCount; b++) {
    const frameOff = b * IMA_ADPCM_BLOCK_FRAMES;
    const remain = Math.max(0, Math.min(IMA_ADPCM_BLOCK_FRAMES, sampleFrames - frameOff));
    for (let ch = 0; ch < channels; ch++) {
      const dstOff = (b * channels + ch) * IMA_ADPCM_BLOCK_BYTES;
      stepPerCh[ch] = encodeImaAdpcmBlock64(
        channelsData[ch]!,
        frameOff,
        remain,
        out,
        dstOff,
        stepPerCh[ch]!,
      );
    }
  }

  return { blocks: out, sampleFrames, channels };
}
