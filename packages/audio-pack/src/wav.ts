export interface DecodedWavAudio {
  readonly sampleRateHz: number;
  readonly channels: 1 | 2;
  readonly sampleFrames: number;
  readonly channelData: readonly Int16Array[];
  readonly loopStartFrame: number;
  readonly loopEndFrame: number;
}

const RIFF_ID = 0x46464952; // "RIFF" LE
const WAVE_ID = 0x45564157; // "WAVE" LE
const FMT_ID = 0x20746d66;  // "fmt " LE
const DATA_ID = 0x61746164; // "data" LE
const SMPL_ID = 0x6c706d73; // "smpl" LE

function clampI16(v: number): number {
  return v < -32768 ? -32768 : v > 32767 ? 32767 : v | 0;
}

/**
 * Decodes PCM (8/16/24/32-bit int) or 32-bit IEEE float WAV buffers + optional `smpl` loop points.
 * Downmixes >2-channel inputs to stereo cleanly.
 */
export function readWav(buffer: ArrayBuffer | Uint8Array): DecodedWavAudio {
  const bytes =
    buffer instanceof Uint8Array
      ? buffer
      : new Uint8Array(buffer);
  if (bytes.byteLength < 12) {
    throw new RangeError('Invalid WAV file: shorter than 12 bytes');
  }
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (dv.getUint32(0, true) !== RIFF_ID || dv.getUint32(8, true) !== WAVE_ID) {
    throw new Error('Invalid WAV header (expected RIFF/WAVE)');
  }

  let audioFormat = 0;
  let numChannels = 0;
  let sampleRate = 0;
  let bitsPerSample = 0;
  let hasFmt = false;
  let dataStart = -1;
  let dataBytes = 0;
  let loopStartFrame = 0;
  let loopEndFrame = 0;

  let pos = 12;
  while (pos + 8 <= bytes.byteLength) {
    const chunkId = dv.getUint32(pos, true);
    const chunkSize = dv.getUint32(pos + 4, true);
    const bodyStart = pos + 8;
    const bodyEnd = Math.min(bytes.byteLength, bodyStart + chunkSize);

    if (chunkId === FMT_ID) {
      if (chunkSize < 16) {
        throw new Error('Invalid WAV fmt chunk (< 16 bytes)');
      }
      audioFormat = dv.getUint16(bodyStart, true);
      numChannels = dv.getUint16(bodyStart + 2, true);
      sampleRate = dv.getUint32(bodyStart + 4, true);
      bitsPerSample = dv.getUint16(bodyStart + 14, true);
      if (audioFormat === 0xfffe && chunkSize >= 40) {
        // WAVE_FORMAT_EXTENSIBLE: subformat GUID first 2 bytes give format tag
        audioFormat = dv.getUint16(bodyStart + 24, true);
      }
      hasFmt = true;
    } else if (chunkId === DATA_ID) {
      dataStart = bodyStart;
      dataBytes = bodyEnd - bodyStart;
    } else if (chunkId === SMPL_ID && bodyEnd - bodyStart >= 36) {
      const numLoops = dv.getUint32(bodyStart + 28, true);
      if (numLoops > 0 && bodyStart + 60 <= bodyEnd) {
        loopStartFrame = dv.getUint32(bodyStart + 44, true);
        loopEndFrame = dv.getUint32(bodyStart + 48, true);
      }
    }

    pos = bodyStart + chunkSize + (chunkSize & 1);
  }

  if (!hasFmt || dataStart < 0) {
    throw new Error('WAV missing required fmt or data chunk');
  }
  if (numChannels < 1) {
    throw new Error(`Invalid WAV channel count: ${numChannels}`);
  }
  if (audioFormat !== 1 && audioFormat !== 3) {
    throw new Error(`Unsupported WAV audio format tag ${audioFormat} (expected PCM=1 or IEEE Float=3)`);
  }

  const bytesPerSample = bitsPerSample >> 3;
  if (
    (audioFormat === 1 && ![1, 2, 3, 4].includes(bytesPerSample)) ||
    (audioFormat === 3 && bytesPerSample !== 4)
  ) {
    throw new Error(`Unsupported WAV sample precision: format=${audioFormat}, bits=${bitsPerSample}`);
  }

  const frameStride = bytesPerSample * numChannels;
  const sampleFrames = Math.floor(dataBytes / frameStride);
  const outChannels: 1 | 2 = numChannels >= 2 ? 2 : 1;
  const ch0 = new Int16Array(sampleFrames);
  const ch1 = outChannels === 2 ? new Int16Array(sampleFrames) : null;

  for (let f = 0; f < sampleFrames; f++) {
    const fOff = dataStart + f * frameStride;
    for (let c = 0; c < outChannels; c++) {
      const sOff = fOff + c * bytesPerSample;
      let val = 0;
      if (audioFormat === 3) {
        const fl = dv.getFloat32(sOff, true);
        const cl = fl < -1 ? -1 : fl > 1 ? 1 : fl;
        val = Math.round(cl * 32767);
      } else if (bytesPerSample === 1) {
        val = (bytes[sOff]! - 128) << 8;
      } else if (bytesPerSample === 2) {
        val = dv.getInt16(sOff, true);
      } else if (bytesPerSample === 3) {
        const b0 = bytes[sOff]!;
        const b1 = bytes[sOff + 1]!;
        const b2 = bytes[sOff + 2]!;
        let i24 = b0 | (b1 << 8) | (b2 << 16);
        if ((i24 & 0x800000) !== 0) i24 |= ~0xffffff;
        val = clampI16(i24 >> 8);
      } else {
        const i32 = dv.getInt32(sOff, true);
        val = clampI16(i32 >> 16);
      }
      if (c === 0) {
        ch0[f] = val;
      } else {
        ch1![f] = val;
      }
    }
  }

  if (loopEndFrame > sampleFrames) {
    loopEndFrame = sampleFrames;
  }
  if (loopStartFrame >= loopEndFrame) {
    loopStartFrame = 0;
    loopEndFrame = 0;
  }

  return {
    sampleRateHz: sampleRate,
    channels: outChannels,
    sampleFrames,
    channelData: ch1 ? [ch0, ch1] : [ch0],
    loopStartFrame,
    loopEndFrame,
  };
}

/**
 * Writes a 16-bit PCM WAV buffer (used for testing & asset interchange).
 */
export function writeWavPcm16(
  channelData: readonly Int16Array[],
  sampleRateHz: number,
  loopStartFrame = 0,
  loopEndFrame = 0,
): Uint8Array {
  const ch = channelData.length === 2 ? 2 : 1;
  const frames = channelData[0]!.length;
  const dataSize = frames * ch * 2;
  const hasLoop = loopEndFrame > loopStartFrame && loopEndFrame <= frames;
  const smplSize = hasLoop ? 68 : 0;
  const totalBytes = 44 + dataSize + smplSize;

  const out = new Uint8Array(totalBytes);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, RIFF_ID, true);
  dv.setUint32(4, totalBytes - 8, true);
  dv.setUint32(8, WAVE_ID, true);
  dv.setUint32(12, FMT_ID, true);
  dv.setUint32(16, 16, true);
  dv.setUint16(20, 1, true);
  dv.setUint16(22, ch, true);
  dv.setUint32(24, sampleRateHz >>> 0, true);
  dv.setUint32(28, sampleRateHz * ch * 2, true);
  dv.setUint16(32, ch * 2, true);
  dv.setUint16(34, 16, true);
  dv.setUint32(36, DATA_ID, true);
  dv.setUint32(40, dataSize, true);

  let pos = 44;
  for (let f = 0; f < frames; f++) {
    dv.setInt16(pos, channelData[0]![f]!, true);
    pos += 2;
    if (ch === 2) {
      dv.setInt16(pos, channelData[1]![f]!, true);
      pos += 2;
    }
  }

  if (hasLoop) {
    dv.setUint32(pos, SMPL_ID, true);
    dv.setUint32(pos + 4, 60, true);
    dv.setUint32(pos + 36, 1, true); // numLoops
    dv.setUint32(pos + 52, loopStartFrame >>> 0, true);
    dv.setUint32(pos + 56, loopEndFrame >>> 0, true);
  }

  return out;
}
