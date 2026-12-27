import { encodeImaAdpcm } from './adpcm';
import { readWav } from './wav';

export const GAB_MAGIC = 0x31424147; // "GAB1"
export const GAB_VERSION = 1;
export const GAB_HEADER_BYTES = 16;
export const GAB_ENTRY_BYTES = 36;

export type GabPackFormat = 'adpcm' | 'pcm-i16';

export interface GabPackAssetInput {
  readonly name: string;
  readonly wavBytes?: ArrayBuffer | Uint8Array;
  readonly channels?: readonly Int16Array[];
  readonly sampleRateHz?: number;
  readonly loopStartFrame?: number;
  readonly loopEndFrame?: number;
  readonly format?: GabPackFormat;
}

interface EncodedEntry {
  nameBytes: Uint8Array;
  payload: Uint8Array;
  sampleFrames: number;
  sampleRateHz: number;
  loopStartFrame: number;
  loopEndFrame: number;
  channels: 1 | 2;
  formatTag: number;
}

const textEncoder = new TextEncoder();

export function packGabBank(inputs: readonly GabPackAssetInput[]): Uint8Array {
  const encoded: EncodedEntry[] = [];

  for (const input of inputs) {
    let channelData: readonly Int16Array[];
    let sampleRateHz: number;
    let loopStartFrame: number;
    let loopEndFrame: number;

    if (input.wavBytes) {
      const wav = readWav(input.wavBytes);
      channelData = wav.channelData;
      sampleRateHz = input.sampleRateHz ?? wav.sampleRateHz;
      loopStartFrame = input.loopStartFrame ?? wav.loopStartFrame;
      loopEndFrame = input.loopEndFrame ?? wav.loopEndFrame;
    } else if (input.channels) {
      channelData = input.channels;
      sampleRateHz = input.sampleRateHz ?? 48_000;
      loopStartFrame = input.loopStartFrame ?? 0;
      loopEndFrame = input.loopEndFrame ?? 0;
    } else {
      throw new Error(`GAB entry "${input.name}" requires either wavBytes or channels`);
    }

    const fmt = input.format ?? 'adpcm';
    const nameBytes = textEncoder.encode(input.name);
    if (fmt === 'adpcm') {
      const res = encodeImaAdpcm(channelData);
      encoded.push({
        nameBytes,
        payload: res.blocks,
        sampleFrames: res.sampleFrames,
        sampleRateHz,
        loopStartFrame,
        loopEndFrame,
        channels: res.channels,
        formatTag: 2, // AudioSampleFormat.ImaAdpcm
      });
    } else {
      const ch = channelData.length === 2 ? 2 : 1;
      const frames = channelData[0]!.length;
      const i16 = new Int16Array(frames * ch);
      if (ch === 1) {
        i16.set(channelData[0]!);
      } else {
        for (let f = 0; f < frames; f++) {
          i16[f * 2] = channelData[0]![f]!;
          i16[f * 2 + 1] = channelData[1]![f]!;
        }
      }
      encoded.push({
        nameBytes,
        payload: new Uint8Array(i16.buffer, i16.byteOffset, i16.byteLength),
        sampleFrames: frames,
        sampleRateHz,
        loopStartFrame,
        loopEndFrame,
        channels: ch,
        formatTag: 1, // AudioSampleFormat.PcmI16
      });
    }
  }

  let nameCursor = GAB_HEADER_BYTES + encoded.length * GAB_ENTRY_BYTES;
  const nameOffsets: number[] = [];
  for (const e of encoded) {
    nameOffsets.push(nameCursor);
    nameCursor += e.nameBytes.length;
  }

  let dataCursor = (nameCursor + 3) & ~3;
  const headerTotalBytes = dataCursor;
  const dataOffsets: number[] = [];
  for (const e of encoded) {
    dataOffsets.push(dataCursor);
    dataCursor = (dataCursor + e.payload.byteLength + 3) & ~3;
  }

  const out = new Uint8Array(dataCursor);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, GAB_MAGIC, true);
  dv.setUint16(4, GAB_VERSION, true);
  dv.setUint16(6, encoded.length, true);
  dv.setUint32(8, headerTotalBytes, true);
  dv.setUint32(12, 0, true);

  for (let i = 0; i < encoded.length; i++) {
    const e = encoded[i]!;
    const off = GAB_HEADER_BYTES + i * GAB_ENTRY_BYTES;
    const nameOff = nameOffsets[i]!;
    const dataOff = dataOffsets[i]!;
    dv.setUint32(off + 0, nameOff, true);
    dv.setUint32(off + 4, e.nameBytes.length, true);
    dv.setUint32(off + 8, dataOff, true);
    dv.setUint32(off + 12, e.payload.byteLength, true);
    dv.setUint32(off + 16, e.sampleFrames, true);
    dv.setUint32(off + 20, e.sampleRateHz, true);
    dv.setUint32(off + 24, e.loopStartFrame, true);
    dv.setUint32(off + 28, e.loopEndFrame, true);
    dv.setUint16(off + 32, e.channels, true);
    dv.setUint16(off + 34, e.formatTag, true);

    out.set(e.nameBytes, nameOff);
    out.set(e.payload, dataOff);
  }

  return out;
}
