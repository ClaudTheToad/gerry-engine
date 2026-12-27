import {
  AudioSampleFormat,
  type AudioEngineHost,
  type UploadedAudioBankHandle,
} from '@gerry-engine/audio-host';

export const GAB_MAGIC = 0x31424147; // "GAB1" little-endian
export const GAB_VERSION = 1;
export const GAB_HEADER_BYTES = 16;
export const GAB_ENTRY_BYTES = 36;

export interface GabEntryDescriptor {
  readonly name: string;
  readonly dataOffset: number;
  readonly dataByteLength: number;
  readonly sampleFrames: number;
  readonly sampleRateHz: number;
  readonly loopStartFrame: number;
  readonly loopEndFrame: number;
  readonly channels: 1 | 2;
  readonly format: number;
}

export interface ParsedGabBank {
  readonly version: number;
  readonly entries: readonly GabEntryDescriptor[];
  readonly payloadBytes: Uint8Array;
}

export interface SoundAsset {
  readonly id: number;
  readonly name?: string;
  readonly durationSeconds: number;
  readonly sampleRateHz: number;
  readonly sampleFrames: number;
  readonly channels: 1 | 2;
  readonly loopStartFrame: number;
  readonly loopEndFrame: number;
  readonly format: number;
  readonly slabByteOffset: number;
  readonly byteLength: number;
}

export interface SoundBank {
  readonly assets: readonly SoundAsset[];
  readonly byName: ReadonlyMap<string, SoundAsset>;
  get(name: string): SoundAsset | undefined;
}

export type LoadableAudioSource =
  | string
  | URL
  | ArrayBuffer
  | Uint8Array
  | AudioBuffer
  | {
      readonly pcmData: Float32Array | Int16Array;
      readonly channels: 1 | 2;
      readonly sampleRateHz: number;
      readonly loopStartFrame?: number;
      readonly loopEndFrame?: number;
      readonly name?: string;
    };

export interface LoadAudioOptions {
  readonly name?: string;
  readonly assetId?: number;
  readonly loopStartFrame?: number;
  readonly loopEndFrame?: number;
  readonly signal?: AbortSignal;
}

const utf8Decoder = new TextDecoder();

export function isGabBankBytes(bytes: ArrayBuffer | Uint8Array): boolean {
  if (bytes.byteLength < GAB_HEADER_BYTES) return false;
  const u8 =
    bytes instanceof Uint8Array
      ? bytes
      : new Uint8Array(bytes, 0, Math.min(4, bytes.byteLength));
  return u8[0] === 0x47 && u8[1] === 0x41 && u8[2] === 0x42 && u8[3] === 0x31;
}

export function parseGabBank(buffer: ArrayBuffer | Uint8Array): ParsedGabBank {
  const bytes =
    buffer instanceof Uint8Array
      ? buffer
      : new Uint8Array(buffer);
  if (bytes.byteLength < GAB_HEADER_BYTES) {
    throw new RangeError(`Invalid .gab container: too short (${bytes.byteLength} B)`);
  }
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const magic = dv.getUint32(0, true);
  if (magic !== GAB_MAGIC) {
    throw new Error(`Invalid .gab magic: expected GAB1, got 0x${magic.toString(16)}`);
  }
  const version = dv.getUint16(4, true);
  if (version !== GAB_VERSION) {
    throw new Error(`Unsupported .gab version: ${version}`);
  }
  const entryCount = dv.getUint16(6, true);
  const tableEnd = GAB_HEADER_BYTES + entryCount * GAB_ENTRY_BYTES;
  if (tableEnd > bytes.byteLength) {
    throw new RangeError(`Truncated .gab table: need ${tableEnd} B, got ${bytes.byteLength} B`);
  }

  const entries: GabEntryDescriptor[] = [];
  for (let i = 0; i < entryCount; i++) {
    const off = GAB_HEADER_BYTES + i * GAB_ENTRY_BYTES;
    const nameOffset = dv.getUint32(off + 0, true);
    const nameLength = dv.getUint32(off + 4, true);
    const dataOffset = dv.getUint32(off + 8, true);
    const dataByteLength = dv.getUint32(off + 12, true);
    const sampleFrames = dv.getUint32(off + 16, true);
    const sampleRateHz = dv.getUint32(off + 20, true);
    const loopStartFrame = dv.getUint32(off + 24, true);
    const loopEndFrame = dv.getUint32(off + 28, true);
    const channels = dv.getUint16(off + 32, true) as 1 | 2;
    const format = dv.getUint16(off + 34, true);

    if (nameOffset + nameLength > bytes.byteLength) {
      throw new RangeError(`Corrupt .gab entry ${i} name bounds`);
    }
    if (dataOffset + dataByteLength > bytes.byteLength) {
      throw new RangeError(`Corrupt .gab entry ${i} data bounds`);
    }
    if (channels !== 1 && channels !== 2) {
      throw new RangeError(`Invalid .gab channel count for entry ${i}: ${channels}`);
    }

    const name = utf8Decoder.decode(bytes.subarray(nameOffset, nameOffset + nameLength));
    entries.push({
      name,
      dataOffset,
      dataByteLength,
      sampleFrames,
      sampleRateHz,
      loopStartFrame,
      loopEndFrame,
      channels,
      format,
    });
  }

  return {
    version,
    entries,
    payloadBytes: bytes,
  };
}

/**
 * Down-quantizes a Web Audio `AudioBuffer` to interleaved `Int16Array` (`PCM_I16`)
 * halving slab memory usage relative to `Float32Array` while preserving `16-bit` dynamic range.
 */
export function audioBufferToInt16Interleaved(buffer: AudioBuffer): {
  pcmData: Int16Array;
  channels: 1 | 2;
  sampleFrames: number;
  sampleRateHz: number;
} {
  const ch = buffer.numberOfChannels >= 2 ? 2 : 1;
  const frames = buffer.length;
  const out = new Int16Array(frames * ch);
  const c0 = buffer.getChannelData(0);

  if (ch === 1) {
    for (let i = 0; i < frames; i++) {
      const s = c0[i]!;
      const clamped = s < -1 ? -1 : s > 1 ? 1 : s;
      out[i] = Math.round(clamped * 32767);
    }
  } else {
    const c1 = buffer.getChannelData(1);
    for (let i = 0; i < frames; i++) {
      const l = c0[i]!;
      const r = c1[i]!;
      const cl = l < -1 ? -1 : l > 1 ? 1 : l;
      const cr = r < -1 ? -1 : r > 1 ? 1 : r;
      out[i * 2] = Math.round(cl * 32767);
      out[i * 2 + 1] = Math.round(cr * 32767);
    }
  }

  return {
    pcmData: out,
    channels: ch,
    sampleFrames: frames,
    sampleRateHz: buffer.sampleRate,
  };
}

export class AssetIdAllocator {
  private readonly used = new Set<number>();
  private nextCursor: number;
  private readonly startId: number;
  private readonly endIdExclusive: number;

  public constructor(assetStart = 8, assetCount = 504) {
    this.startId = Math.max(8, Math.trunc(assetStart));
    this.endIdExclusive = Math.min(512, this.startId + Math.max(1, Math.trunc(assetCount)));
    this.nextCursor = this.startId;
  }

  public allocate(preferredId?: number): number {
    if (preferredId !== undefined) {
      if (preferredId < this.startId || preferredId >= this.endIdExclusive) {
        throw new RangeError(
          `Asset ID ${preferredId} outside configured range [${this.startId}..${this.endIdExclusive})`,
        );
      }
      this.used.add(preferredId);
      return preferredId;
    }

    const span = this.endIdExclusive - this.startId;
    for (let n = 0; n < span; n++) {
      const candidate = this.startId + ((this.nextCursor - this.startId + n) % span);
      if (!this.used.has(candidate)) {
        this.used.add(candidate);
        this.nextCursor = candidate + 1;
        return candidate;
      }
    }
    throw new Error(`No free asset IDs remaining in range [${this.startId}..${this.endIdExclusive})`);
  }

  public release(assetId: number): void {
    this.used.delete(assetId);
  }
}

function handleToSoundAsset(
  handle: UploadedAudioBankHandle,
  name: string | undefined,
  loopStartFrame: number,
  loopEndFrame: number,
): SoundAsset {
  return {
    id: handle.assetId,
    name,
    durationSeconds: handle.sampleRateHz > 0 ? handle.sampleFrames / handle.sampleRateHz : 0,
    sampleRateHz: handle.sampleRateHz,
    sampleFrames: handle.sampleFrames,
    channels: handle.channels,
    loopStartFrame,
    loopEndFrame,
    format: handle.format,
    slabByteOffset: handle.slabByteOffset,
    byteLength: handle.byteLength,
  };
}

export async function loadSingleAudioAsset(
  host: AudioEngineHost,
  allocator: AssetIdAllocator,
  source: LoadableAudioSource,
  options?: LoadAudioOptions,
): Promise<SoundAsset> {
  if (typeof source === 'object' && source !== null && 'pcmData' in source) {
    const id = allocator.allocate(options?.assetId);
    const loopStart = options?.loopStartFrame ?? source.loopStartFrame ?? 0;
    const loopEnd = options?.loopEndFrame ?? source.loopEndFrame ?? 0;
    const handle = await host.uploader.uploadPcmAsset({
      assetId: id,
      pcmData: source.pcmData,
      channels: source.channels,
      sampleRateHz: source.sampleRateHz,
      loopStartFrame: loopStart,
      loopEndFrame: loopEnd,
    });
    return handleToSoundAsset(handle, options?.name ?? source.name, loopStart, loopEnd);
  }

  if (typeof AudioBuffer !== 'undefined' && source instanceof AudioBuffer) {
    const conv = audioBufferToInt16Interleaved(source);
    const id = allocator.allocate(options?.assetId);
    const loopStart = options?.loopStartFrame ?? 0;
    const loopEnd = options?.loopEndFrame ?? 0;
    const handle = await host.uploader.uploadPcmAsset({
      assetId: id,
      pcmData: conv.pcmData,
      channels: conv.channels,
      sampleRateHz: conv.sampleRateHz,
      loopStartFrame: loopStart,
      loopEndFrame: loopEnd,
    });
    return handleToSoundAsset(handle, options?.name, loopStart, loopEnd);
  }

  let rawBytes: ArrayBuffer;
  if (typeof source === 'string' || source instanceof URL) {
    const resp = await fetch(source.toString(), { signal: options?.signal });
    if (!resp.ok) {
      throw new Error(`Failed to fetch audio asset ${source.toString()}: HTTP ${resp.status}`);
    }
    rawBytes = await resp.arrayBuffer();
  } else if (source instanceof Uint8Array) {
    rawBytes = source.buffer.slice(source.byteOffset, source.byteOffset + source.byteLength) as ArrayBuffer;
  } else if (source instanceof ArrayBuffer) {
    rawBytes = source;
  } else {
    throw new TypeError('Unsupported audio source in load()');
  }

  if (isGabBankBytes(rawBytes)) {
    const parsed = parseGabBank(rawBytes);
    const entry = options?.name
      ? parsed.entries.find((e) => e.name === options.name)
      : parsed.entries[0];
    if (!entry) {
      throw new Error(`No matching .gab entry found for "${options?.name ?? '<first>'}"`);
    }
    return uploadGabEntry(host, allocator, parsed, entry, options?.assetId);
  }

  if (typeof host.context.decodeAudioData !== 'function') {
    throw new Error('AudioContext.decodeAudioData is unavailable in this environment');
  }
  const decoded = await host.context.decodeAudioData(rawBytes.slice(0));
  const conv = audioBufferToInt16Interleaved(decoded);
  const id = allocator.allocate(options?.assetId);
  const loopStart = options?.loopStartFrame ?? 0;
  const loopEnd = options?.loopEndFrame ?? 0;
  const handle = await host.uploader.uploadPcmAsset({
    assetId: id,
    pcmData: conv.pcmData,
    channels: conv.channels,
    sampleRateHz: conv.sampleRateHz,
    loopStartFrame: loopStart,
    loopEndFrame: loopEnd,
  });
  return handleToSoundAsset(handle, options?.name, loopStart, loopEnd);
}

async function uploadGabEntry(
  host: AudioEngineHost,
  allocator: AssetIdAllocator,
  parsed: ParsedGabBank,
  entry: GabEntryDescriptor,
  preferredAssetId?: number,
): Promise<SoundAsset> {
  const slice = parsed.payloadBytes.subarray(
    entry.dataOffset,
    entry.dataOffset + entry.dataByteLength,
  );
  const id = allocator.allocate(preferredAssetId);

  let handle: UploadedAudioBankHandle;
  if (entry.format === AudioSampleFormat.ImaAdpcm) {
    handle = await host.uploader.uploadImaAdpcmAsset({
      assetId: id,
      adpcmBlocks: slice,
      sampleFrames: entry.sampleFrames,
      channels: entry.channels,
      sampleRateHz: entry.sampleRateHz,
      loopStartFrame: entry.loopStartFrame,
      loopEndFrame: entry.loopEndFrame,
    });
  } else if (entry.format === AudioSampleFormat.PcmI16) {
    const copy = slice.slice();
    const pcmData = new Int16Array(copy.buffer, copy.byteOffset, copy.byteLength >> 1);
    handle = await host.uploader.uploadPcmAsset({
      assetId: id,
      pcmData,
      channels: entry.channels,
      sampleRateHz: entry.sampleRateHz,
      loopStartFrame: entry.loopStartFrame,
      loopEndFrame: entry.loopEndFrame,
    });
  } else if (entry.format === AudioSampleFormat.PcmF32) {
    const copy = slice.slice();
    const pcmData = new Float32Array(copy.buffer, copy.byteOffset, copy.byteLength >> 2);
    handle = await host.uploader.uploadPcmAsset({
      assetId: id,
      pcmData,
      channels: entry.channels,
      sampleRateHz: entry.sampleRateHz,
      loopStartFrame: entry.loopStartFrame,
      loopEndFrame: entry.loopEndFrame,
    });
  } else {
    allocator.release(id);
    throw new Error(`Unsupported .gab sample format ${entry.format} for entry "${entry.name}"`);
  }

  return handleToSoundAsset(handle, entry.name, entry.loopStartFrame, entry.loopEndFrame);
}

export async function loadGabBank(
  host: AudioEngineHost,
  allocator: AssetIdAllocator,
  source: string | URL | ArrayBuffer | Uint8Array,
  signal?: AbortSignal,
): Promise<SoundBank> {
  let rawBytes: ArrayBuffer | Uint8Array;
  if (typeof source === 'string' || source instanceof URL) {
    const resp = await fetch(source.toString(), { signal });
    if (!resp.ok) {
      throw new Error(`Failed to fetch .gab soundbank ${source.toString()}: HTTP ${resp.status}`);
    }
    rawBytes = await resp.arrayBuffer();
  } else {
    rawBytes = source;
  }

  const parsed = parseGabBank(rawBytes);
  const assets: SoundAsset[] = [];
  const byName = new Map<string, SoundAsset>();

  for (const entry of parsed.entries) {
    const asset = await uploadGabEntry(host, allocator, parsed, entry);
    assets.push(asset);
    if (entry.name.length > 0) {
      byName.set(entry.name, asset);
    }
  }

  return {
    assets,
    byName,
    get(name: string): SoundAsset | undefined {
      return byName.get(name);
    },
  };
}
