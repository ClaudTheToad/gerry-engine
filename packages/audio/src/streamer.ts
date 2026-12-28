import {
  type AudioEngineHost,
  AudioSampleFormat,
  IMA_ADPCM_BLOCK_BYTES_CONST,
  IMA_ADPCM_BLOCK_FRAMES_CONST,
  supportsWebCodecsOpusDecoder,
} from '@gerry-engine/audio-host';
import {
  type AssetIdAllocator,
  GAB_ENTRY_BYTES,
  GAB_HEADER_BYTES,
  type GabEntryDescriptor,
  parseGabBank,
} from './loader';
import {
  OpusDecoderSession,
  type OpusWorkerDecodedReply,
  type OpusWorkerErrorReply,
  type OpusWorkerFlushedReply,
  type OpusWorkerInbound,
} from './opus-session';
import { type PlayOptions, type VoiceEndReason } from './sources';

export const STREAM_PING_PONG_HALF_BYTES = 256 * 1024; // 256 KiB per half (512 KiB ping-pong pair)
export const STREAM_CROSSFADE_MS = 8;
export const MAX_STREAM_SLOTS = 32;

const DEFAULT_CHUNK_SECONDS = 2.0;

export interface StreamByteRangeReader {
  readRange(startByte: number, endByteExclusive: number, signal?: AbortSignal): Promise<Uint8Array> | Uint8Array;
  readonly totalBytes?: number;
  readonly entryName?: string;
  readonly format?: 'gab' | 'opus' | 'ogg';
}

export interface OpusPacketInput {
  readonly data: Uint8Array | ArrayBuffer;
  readonly timestampUs: number;
  readonly durationUs?: number;
  readonly isKey?: boolean;
}

export interface StreamWorkerLike {
  postMessage(msg: OpusWorkerInbound, transfer?: Transferable[]): void;
  terminate(): void;
  onmessage: ((ev: { data: OpusWorkerDecodedReply | OpusWorkerErrorReply | OpusWorkerFlushedReply }) => void) | null;
  onerror?: ((ev: { message?: string }) => void) | null;
}

export interface OpusStreamSource {
  readonly codec: 'opus';
  readonly sampleRateHz?: number;
  readonly channels?: 1 | 2;
  readonly description?: Uint8Array | ArrayBuffer;
  readonly packets?: Iterable<OpusPacketInput> | AsyncIterable<OpusPacketInput>;
  readonly url?: string | URL;
  readonly bytes?: ArrayBuffer | Uint8Array;
  readonly reader?: StreamByteRangeReader;
  readonly workerFactory?: () => StreamWorkerLike;
}

export type GabStreamSource = string | URL | ArrayBuffer | Uint8Array | StreamByteRangeReader;
export type StreamSource = GabStreamSource | OpusStreamSource;

export interface StreamOptions extends PlayOptions {
  /** Select entry name inside a multi-entry `.gab` bank (defaults to entry 0). */
  readonly entryName?: string;
  /** Target chunk duration in seconds per ping-pong half (clamped to fit 256 KiB; default `2.0`). */
  readonly chunkSeconds?: number;
  /** Optional explicit frame count per chunk (aligned to 64 frames for ADPCM, clamped to 256 KiB). */
  readonly chunkFrames?: number;
  /** Optional AbortSignal to cancel initial header/chunk load. */
  readonly signal?: AbortSignal;
  /** Start playing immediately once Chunk 0 is staged (default `true`). */
  readonly autoplay?: boolean;
  /** Optional custom Opus worker factory (falls back to `./opus-decoder.worker.ts` or in-thread session). */
  readonly workerFactory?: () => StreamWorkerLike;
}

export interface StreamPlayVoiceCommand {
  readonly assetId: number;
  readonly fadeSamples: number;
  readonly onEnded: (voiceId: number, reason: VoiceEndReason) => void;
}

export interface StreamHostBridge {
  readonly host: AudioEngineHost;
  readonly assetAllocator: AssetIdAllocator;
  playStreamVoice(
    options: PlayOptions,
    cmd: StreamPlayVoiceCommand,
  ): { voiceId: number; sampleRateHz: number };
  stopStreamVoice(voiceId: number, fadeSamples: number): void;
  onStreamDisposed(stream: AudioStream): void;
}

export class StreamSlotAllocator {
  private usedMask = 0;

  public allocate(): number {
    for (let slot = 0; slot < MAX_STREAM_SLOTS; slot++) {
      if ((this.usedMask & (1 << slot)) === 0) {
        this.usedMask |= 1 << slot;
        return slot;
      }
    }
    throw new RangeError(`All ${MAX_STREAM_SLOTS} streaming slab slots are active`);
  }

  public release(slot: number): void {
    if (slot >= 0 && slot < MAX_STREAM_SLOTS) {
      this.usedMask &= ~(1 << slot);
    }
  }

  public get activeCount(): number {
    let count = 0;
    for (let s = 0; s < MAX_STREAM_SLOTS; s++) {
      if ((this.usedMask & (1 << s)) !== 0) count++;
    }
    return count;
  }
}

interface RangeSourceAdapter {
  readRange(startByte: number, endByteExclusive: number, signal?: AbortSignal): Promise<Uint8Array>;
  readonly totalBytes: number | undefined;
}

function createMemoryRangeAdapter(bytes: Uint8Array): RangeSourceAdapter {
  return {
    totalBytes: bytes.byteLength,
    async readRange(startByte: number, endByteExclusive: number): Promise<Uint8Array> {
      const clampedEnd = Math.min(bytes.byteLength, Math.max(startByte, endByteExclusive));
      return bytes.subarray(startByte, clampedEnd);
    },
  };
}

function createUrlRangeAdapter(url: string): RangeSourceAdapter {
  let cachedFullBody: Uint8Array | null = null;
  let totalBytes: number | undefined;

  return {
    get totalBytes() {
      return totalBytes;
    },
    async readRange(startByte: number, endByteExclusive: number, signal?: AbortSignal): Promise<Uint8Array> {
      if (cachedFullBody !== null) {
        const end = Math.min(cachedFullBody.byteLength, Math.max(startByte, endByteExclusive));
        return cachedFullBody.subarray(startByte, end);
      }
      const endInclusive = Math.max(startByte, endByteExclusive - 1);
      const resp = await fetch(url, {
        headers: { Range: `bytes=${startByte}-${endInclusive}` },
        signal,
      });
      if (!resp.ok && resp.status !== 206) {
        throw new Error(`HTTP ${resp.status} while streaming range ${startByte}-${endInclusive} from ${url}`);
      }
      if (resp.status === 206) {
        const cr = resp.headers?.get?.('content-range');
        if (cr) {
          const slashIdx = cr.lastIndexOf('/');
          if (slashIdx >= 0) {
            const parsed = Number(cr.slice(slashIdx + 1));
            if (Number.isFinite(parsed) && parsed > 0) {
              totalBytes = parsed;
            }
          }
        }
        return new Uint8Array(await resp.arrayBuffer());
      }
      // Static server ignored Range header and returned HTTP 200 full body
      const full = new Uint8Array(await resp.arrayBuffer());
      cachedFullBody = full;
      totalBytes = full.byteLength;
      const end = Math.min(full.byteLength, Math.max(startByte, endByteExclusive));
      return full.subarray(startByte, end);
    },
  };
}

function toRangeAdapter(src: GabStreamSource): RangeSourceAdapter {
  if (typeof src === 'string' || src instanceof URL) {
    return createUrlRangeAdapter(src.toString());
  }
  if (src instanceof Uint8Array) {
    return createMemoryRangeAdapter(src);
  }
  if (src instanceof ArrayBuffer) {
    return createMemoryRangeAdapter(new Uint8Array(src));
  }
  if (typeof src === 'object' && src !== null && 'readRange' in src) {
    return {
      totalBytes: src.totalBytes,
      async readRange(startByte, endByteExclusive, signal) {
        return src.readRange(startByte, endByteExclusive, signal);
      },
    };
  }
  throw new TypeError('Unsupported streaming audio source');
}

function isOpusStreamSource(src: StreamSource): src is OpusStreamSource {
  return typeof src === 'object' && src !== null && 'codec' in src && src.codec === 'opus';
}

function hasMagic(bytes: Uint8Array, b0: number, b1: number, b2: number, b3: number): boolean {
  return (
    bytes.byteLength >= 4 &&
    bytes[0] === b0 &&
    bytes[1] === b1 &&
    bytes[2] === b2 &&
    bytes[3] === b3
  );
}

interface DecodedStreamChunk {
  readonly sampleFrames: number;
  readonly channels: 1 | 2;
  readonly sampleRateHz: number;
  readonly format: number;
  readonly isFinal: boolean;
  readonly dataBytes: Uint8Array; // points to pre-allocated staging slice
}

interface StreamChunkProducer {
  readonly channels: 1 | 2;
  readonly sampleRateHz: number;
  readonly totalDurationSeconds?: number;
  pullNextChunk(signal?: AbortSignal): Promise<DecodedStreamChunk | null>;
  rewind(): Promise<void>;
  close(): void;
}

/**
 * Native byte-range `.gab` chunk producer: reads exact frame/block byte ranges into one
 * pre-allocated `256 KiB` staging buffer (zero heap allocations on steady refills, zero CPU decode
 * for 4:1 IMA-ADPCM).
 */
async function createGabChunkProducer(
  adapter: RangeSourceAdapter,
  stagingBytes: Uint8Array,
  options: StreamOptions,
): Promise<StreamChunkProducer> {
  // Fetch initial header window (covers 16 B header + up to ~113 entry descriptors + short name table)
  const initialProbe = await adapter.readRange(0, 4096, options.signal);
  if (initialProbe.byteLength < GAB_HEADER_BYTES) {
    throw new RangeError(`Invalid .gab stream header (${initialProbe.byteLength} B)`);
  }
  const dv0 = new DataView(initialProbe.buffer, initialProbe.byteOffset, initialProbe.byteLength);
  const entryCount = dv0.getUint16(6, true);
  let headerBytes = initialProbe;
  const tableEnd = GAB_HEADER_BYTES + entryCount * GAB_ENTRY_BYTES;
  let maxNameEnd = tableEnd;
  if (tableEnd > headerBytes.byteLength) {
    headerBytes = await adapter.readRange(0, tableEnd + 1024, options.signal);
  }
  const dv = new DataView(headerBytes.buffer, headerBytes.byteOffset, headerBytes.byteLength);
  for (let i = 0; i < entryCount; i++) {
    const off = GAB_HEADER_BYTES + i * GAB_ENTRY_BYTES;
    const nameEnd = dv.getUint32(off + 0, true) + dv.getUint32(off + 4, true);
    if (nameEnd > maxNameEnd) maxNameEnd = nameEnd;
  }
  if (maxNameEnd > headerBytes.byteLength) {
    headerBytes = await adapter.readRange(0, maxNameEnd, options.signal);
  }

  // Build synthetic prefix slice matching parseGabBank bounds check only on header+table+names
  const patchedHeader = new Uint8Array(Math.max(headerBytes.byteLength, maxNameEnd));
  patchedHeader.set(headerBytes.subarray(0, maxNameEnd));
  // Parse entry headers carefully without requiring full data payload in memory
  const pdv = new DataView(patchedHeader.buffer);
  const magic = pdv.getUint32(0, true);
  if (magic !== 0x31424147) {
    throw new Error(`Invalid .gab stream magic: 0x${magic.toString(16)}`);
  }
  const utf8 = new TextDecoder();
  const entries: GabEntryDescriptor[] = [];
  for (let i = 0; i < entryCount; i++) {
    const off = GAB_HEADER_BYTES + i * GAB_ENTRY_BYTES;
    const nameOffset = pdv.getUint32(off + 0, true);
    const nameLength = pdv.getUint32(off + 4, true);
    entries.push({
      name: utf8.decode(patchedHeader.subarray(nameOffset, nameOffset + nameLength)),
      dataOffset: pdv.getUint32(off + 8, true),
      dataByteLength: pdv.getUint32(off + 12, true),
      sampleFrames: pdv.getUint32(off + 16, true),
      sampleRateHz: pdv.getUint32(off + 20, true),
      loopStartFrame: pdv.getUint32(off + 24, true),
      loopEndFrame: pdv.getUint32(off + 28, true),
      channels: pdv.getUint16(off + 32, true) as 1 | 2,
      format: pdv.getUint16(off + 34, true),
    });
  }

  // Note: if full bank happened to fit in initialProbe, parseGabBank compatibility stays valid
  void parseGabBank;

  const entry = options.entryName
    ? entries.find((e) => e.name === options.entryName)
    : entries[0];
  if (!entry) {
    throw new Error(`Stream .gab entry "${options.entryName ?? '<0>'}" not found`);
  }

  const channels = entry.channels;
  const sampleRateHz = entry.sampleRateHz;
  const format = entry.format;
  const halfCapacity = stagingBytes.byteLength;

  let blockFrames: number;
  let bytesPerChunkUnit: number;
  if (format === AudioSampleFormat.ImaAdpcm) {
    blockFrames = IMA_ADPCM_BLOCK_FRAMES_CONST;
    bytesPerChunkUnit = IMA_ADPCM_BLOCK_BYTES_CONST * channels;
  } else if (format === AudioSampleFormat.PcmI16) {
    blockFrames = 1;
    bytesPerChunkUnit = channels * 2;
  } else if (format === AudioSampleFormat.PcmF32) {
    blockFrames = 1;
    bytesPerChunkUnit = channels * 4;
  } else {
    throw new Error(`Unsupported .gab sample format for streaming: ${format}`);
  }

  const maxUnitsPerHalf = Math.max(1, Math.floor(halfCapacity / bytesPerChunkUnit));
  const requestedFrames =
    options.chunkFrames !== undefined
      ? options.chunkFrames
      : Math.round(sampleRateHz * (options.chunkSeconds ?? DEFAULT_CHUNK_SECONDS));
  const desiredUnits = Math.max(1, Math.ceil(requestedFrames / blockFrames));
  const unitsPerChunk = Math.min(maxUnitsPerHalf, desiredUnits);

  let frameCursor = 0;
  let byteCursor = entry.dataOffset;
  const dataEnd = entry.dataOffset + entry.dataByteLength;

  return {
    channels,
    sampleRateHz,
    totalDurationSeconds: entry.sampleFrames / sampleRateHz,
    async pullNextChunk(signal?: AbortSignal): Promise<DecodedStreamChunk | null> {
      if (frameCursor >= entry.sampleFrames || byteCursor >= dataEnd) {
        return null;
      }
      const remainingFrames = entry.sampleFrames - frameCursor;
      const chunkMaxFrames = unitsPerChunk * blockFrames;
      const framesInChunk = Math.min(remainingFrames, chunkMaxFrames);
      const unitsInChunk = Math.ceil(framesInChunk / blockFrames);
      const bytesNeeded = Math.min(unitsInChunk * bytesPerChunkUnit, dataEnd - byteCursor);
      if (bytesNeeded <= 0) {
        return null;
      }

      const fetched = await adapter.readRange(byteCursor, byteCursor + bytesNeeded, signal);
      if (signal?.aborted || fetched.byteLength === 0) {
        return null;
      }
      const copyLen = Math.min(bytesNeeded, fetched.byteLength, stagingBytes.byteLength);
      stagingBytes.set(fetched.subarray(0, copyLen), 0);

      frameCursor += framesInChunk;
      byteCursor += copyLen;
      const isFinal = frameCursor >= entry.sampleFrames || byteCursor >= dataEnd;

      return {
        sampleFrames: framesInChunk,
        channels,
        sampleRateHz,
        format,
        isFinal,
        dataBytes: stagingBytes.subarray(0, copyLen),
      };
    },
    async rewind(): Promise<void> {
      frameCursor = 0;
      byteCursor = entry.dataOffset;
    },
    close(): void {
      // No background decoder or worker to tear down
    },
  };
}

/**
 * Lightweight Ogg page demuxer extracting OpusHead metadata and raw Opus packets.
 */
function parseOggOpusPackets(bytes: Uint8Array): {
  sampleRateHz: number;
  channels: 1 | 2;
  description?: Uint8Array;
  packets: OpusPacketInput[];
} {
  let pos = 0;
  let sampleRateHz = 48_000;
  let channels: 1 | 2 = 2;
  let description: Uint8Array | undefined;
  let seenHead = false;
  let seenTags = false;
  let prevGranulePos = 0n;
  const packets: OpusPacketInput[] = [];
  let pendingPacketChunks: Uint8Array[] = [];

  while (pos + 27 <= bytes.byteLength) {
    if (
      bytes[pos] !== 0x4f ||
      bytes[pos + 1] !== 0x67 ||
      bytes[pos + 2] !== 0x67 ||
      bytes[pos + 3] !== 0x53
    ) {
      break;
    }
    const dv = new DataView(bytes.buffer, bytes.byteOffset + pos, bytes.byteLength - pos);
    const granulePos = dv.getBigUint64(6, true);
    const numSegments = bytes[pos + 26]!;
    const segTableStart = pos + 27;
    const bodyStart = segTableStart + numSegments;
    if (bodyStart > bytes.byteLength) break;

    let bodyCursor = bodyStart;
    const pagePackets: Uint8Array[] = [];
    for (let s = 0; s < numSegments; s++) {
      const segLen = bytes[segTableStart + s]!;
      const segBytes = bytes.subarray(bodyCursor, Math.min(bytes.byteLength, bodyCursor + segLen));
      bodyCursor += segLen;
      pendingPacketChunks.push(segBytes);
      if (segLen < 255) {
        if (pendingPacketChunks.length === 1) {
          pagePackets.push(pendingPacketChunks[0]!);
        } else {
          let totalLen = 0;
          for (let k = 0; k < pendingPacketChunks.length; k++) totalLen += pendingPacketChunks[k]!.byteLength;
          const merged = new Uint8Array(totalLen);
          let writeOff = 0;
          for (let k = 0; k < pendingPacketChunks.length; k++) {
            merged.set(pendingPacketChunks[k]!, writeOff);
            writeOff += pendingPacketChunks[k]!.byteLength;
          }
          pagePackets.push(merged);
        }
        pendingPacketChunks = [];
      }
    }
    pos = bodyCursor;

    const deltaSamples =
      seenTags && granulePos > prevGranulePos ? Number(granulePos - prevGranulePos) : 0;
    const audioPackets: Uint8Array[] = [];
    for (let i = 0; i < pagePackets.length; i++) {
      const pkt = pagePackets[i]!;
      if (
        !seenHead &&
        pkt.byteLength >= 19 &&
        pkt[0] === 0x4f &&
        pkt[1] === 0x70 &&
        pkt[2] === 0x75 &&
        pkt[3] === 0x73 &&
        pkt[4] === 0x48 &&
        pkt[5] === 0x65 &&
        pkt[6] === 0x61 &&
        pkt[7] === 0x64
      ) {
        seenHead = true;
        channels = (pkt[9]! >= 2 ? 2 : 1) as 1 | 2;
        sampleRateHz = 48_000; // Opus internal clock is always 48 kHz
        description = pkt.slice();
        continue;
      }
      if (
        !seenTags &&
        pkt.byteLength >= 8 &&
        pkt[0] === 0x4f &&
        pkt[1] === 0x70 &&
        pkt[2] === 0x75 &&
        pkt[3] === 0x73 &&
        pkt[4] === 0x54 &&
        pkt[5] === 0x61 &&
        pkt[6] === 0x67 &&
        pkt[7] === 0x73
      ) {
        seenTags = true;
        continue;
      }
      audioPackets.push(pkt);
    }

    if (audioPackets.length > 0) {
      const perPacketUs =
        deltaSamples > 0
          ? Math.round(((deltaSamples / 48_000) * 1_000_000) / audioPackets.length)
          : 20_000;
      const baseTsUs = Math.round((Number(prevGranulePos) / 48_000) * 1_000_000);
      for (let i = 0; i < audioPackets.length; i++) {
        packets.push({
          data: audioPackets[i]!,
          timestampUs: baseTsUs + i * perPacketUs,
          durationUs: perPacketUs,
          isKey: true,
        });
      }
      prevGranulePos = granulePos;
    }
  }

  return { sampleRateHz, channels, description, packets };
}

/**
 * WebCodecs `AudioDecoder` (`opus`) worker/session chunk producer quantizing decoded frames
 * directly into a pre-allocated `256 KiB` `Int16Array` (`PCM_I16`) staging buffer.
 */
async function createOpusChunkProducer(
  source: OpusStreamSource,
  stagingBytes: Uint8Array,
  options: StreamOptions,
): Promise<StreamChunkProducer> {
  const stagingI16 = new Int16Array(
    stagingBytes.buffer,
    stagingBytes.byteOffset,
    Math.floor(stagingBytes.byteLength / 2),
  );

  let sampleRateHz = source.sampleRateHz ?? 48_000;
  let channels: 1 | 2 = source.channels ?? 2;
  let description = source.description;
  let packetsSource = source.packets;

  if (!packetsSource) {
    let rawOgg: Uint8Array;
    if (source.bytes) {
      rawOgg = source.bytes instanceof Uint8Array ? source.bytes : new Uint8Array(source.bytes);
    } else if (source.url) {
      const resp = await fetch(source.url.toString(), { signal: options.signal });
      if (!resp.ok) {
        throw new Error(`HTTP ${resp.status} fetching Opus stream ${source.url.toString()}`);
      }
      rawOgg = new Uint8Array(await resp.arrayBuffer());
    } else if (source.reader) {
      const end = source.reader.totalBytes ?? 64 * 1024 * 1024;
      rawOgg = await source.reader.readRange(0, end, options.signal);
    } else {
      throw new TypeError('OpusStreamSource requires packets, bytes, url, or reader');
    }
    const parsed = parseOggOpusPackets(rawOgg);
    sampleRateHz = source.sampleRateHz ?? parsed.sampleRateHz;
    channels = source.channels ?? parsed.channels;
    description = description ?? parsed.description;
    packetsSource = parsed.packets;
  }

  const maxFramesPerHalf = Math.max(1, Math.floor(stagingI16.length / channels));
  const requestedFrames =
    options.chunkFrames ?? Math.round(sampleRateHz * (options.chunkSeconds ?? DEFAULT_CHUNK_SECONDS));
  const targetChunkFrames = Math.max(64, Math.min(maxFramesPerHalf, requestedFrames));

  let cachedPackets: OpusPacketInput[] | null = Array.isArray(packetsSource) ? packetsSource : null;
  const packetList = async (): Promise<OpusPacketInput[]> => {
    if (cachedPackets !== null) return cachedPackets;
    const collected: OpusPacketInput[] = [];
    for await (const pkt of packetsSource!) {
      collected.push(pkt);
    }
    cachedPackets = collected;
    return collected;
  };

  const packets = await packetList();

  // Check WebCodecs AudioDecoder support or custom injected workerFactory
  const workerFactory = options.workerFactory ?? source.workerFactory;
  const hasNativeWorker = typeof Worker !== 'undefined';
  if (!workerFactory && !(await supportsWebCodecsOpusDecoder(sampleRateHz))) {
    // Allow direct OpusDecoderSession when AudioDecoder global is mocked in tests even without isConfigSupported
    const g = globalThis as { AudioDecoder?: unknown };
    if (typeof g.AudioDecoder !== 'function') {
      throw new Error('WebCodecs Opus AudioDecoder is unavailable in this environment');
    }
  }

  const decodedQueue: OpusWorkerDecodedReply[] = [];
  let queuedFrames = 0;
  let workerError: Error | null = null;
  let flushResolvers: Map<number, () => void> = new Map();
  let outputWaiters: Array<() => void> = [];
  let nextFlushReqId = 1;

  const notifyWaiters = (): void => {
    while (outputWaiters.length > 0) {
      outputWaiters.shift()!();
    }
  };

  const onReply = (msg: OpusWorkerDecodedReply | OpusWorkerErrorReply | OpusWorkerFlushedReply): void => {
    if (msg.type === 'PCM_I16') {
      decodedQueue.push(msg);
      queuedFrames += msg.sampleFrames;
      notifyWaiters();
    } else if (msg.type === 'FLUSHED') {
      const res = flushResolvers.get(msg.reqId);
      if (res) {
        flushResolvers.delete(msg.reqId);
        res();
      }
      notifyWaiters();
    } else if (msg.type === 'ERROR') {
      workerError = new Error(msg.message);
      notifyWaiters();
    }
  };

  let worker: StreamWorkerLike | null = null;
  let directSession: OpusDecoderSession | null = null;

  const initDecoder = (): void => {
    const descBuf = description
      ? description instanceof ArrayBuffer
        ? description.slice(0)
        : description.buffer.slice(description.byteOffset, description.byteOffset + description.byteLength)
      : undefined;
    if (workerFactory || hasNativeWorker) {
      worker = workerFactory
        ? workerFactory()
        : (new Worker(new URL('./opus-decoder.worker.ts', import.meta.url), {
            type: 'module',
          }) as unknown as StreamWorkerLike);
      worker.onmessage = (ev) => onReply(ev.data);
      worker.onerror = (ev) => {
        workerError = new Error(ev.message ?? 'Opus decoder worker error');
        notifyWaiters();
      };
      const transfer: Transferable[] = descBuf ? [descBuf as ArrayBuffer] : [];
      worker.postMessage(
        {
          type: 'INIT',
          sampleRate: sampleRateHz,
          channels,
          description: descBuf as ArrayBuffer | undefined,
        },
        transfer,
      );
    } else {
      directSession = new OpusDecoderSession(
        (reply) => onReply(reply),
        (err) => {
          workerError = err;
          notifyWaiters();
        },
      );
      directSession.init(sampleRateHz, channels, descBuf as ArrayBuffer | undefined);
    }
  };

  initDecoder();

  let packetCursor = 0;
  let flushSent = false;
  let flushDone = false;
  let partiallyConsumedOffsetFrames = 0;

  const feedMorePackets = async (signal?: AbortSignal): Promise<void> => {
    if (signal?.aborted) {
      throw new Error('Opus stream aborted');
    }
    const batchTargetFrames = targetChunkFrames;
    let fedThisPass = 0;
    while (packetCursor < packets.length && queuedFrames < batchTargetFrames && fedThisPass < 128) {
      const pkt = packets[packetCursor++]!;
      const rawBuf =
        pkt.data instanceof ArrayBuffer
          ? pkt.data.slice(0)
          : pkt.data.buffer.slice(pkt.data.byteOffset, pkt.data.byteOffset + pkt.data.byteLength);
      if (worker) {
        worker.postMessage(
          {
            type: 'DECODE',
            seq: packetCursor - 1,
            packet: rawBuf as ArrayBuffer,
            timestampUs: pkt.timestampUs,
            durationUs: pkt.durationUs,
            isKey: pkt.isKey ?? true,
          },
          [rawBuf as ArrayBuffer],
        );
      } else if (directSession) {
        directSession.decodePacket(rawBuf as ArrayBuffer, pkt.timestampUs, pkt.durationUs, pkt.isKey ?? true);
      }
      fedThisPass++;
    }
    if (packetCursor >= packets.length && !flushSent) {
      flushSent = true;
      if (worker) {
        const reqId = nextFlushReqId++;
        const p = new Promise<void>((res) => flushResolvers.set(reqId, res));
        worker.postMessage({ type: 'FLUSH', reqId });
        await p;
        flushDone = true;
      } else if (directSession) {
        await directSession.flush();
        flushDone = true;
      }
    }
  };

  return {
    channels,
    sampleRateHz,
    async pullNextChunk(signal?: AbortSignal): Promise<DecodedStreamChunk | null> {
      while (queuedFrames < targetChunkFrames && !(flushDone && packetCursor >= packets.length)) {
        if (workerError) throw workerError;
        const prevLen = decodedQueue.length;
        const prevDone = flushDone;
        await feedMorePackets(signal);
        if (workerError) throw workerError;
        if (queuedFrames >= targetChunkFrames || (flushDone && packetCursor >= packets.length)) {
          break;
        }
        if (decodedQueue.length === prevLen && flushDone === prevDone) {
          await new Promise<void>((res) => {
            outputWaiters.push(res);
          });
        }
      }

      if (queuedFrames <= 0) {
        return null;
      }

      let framesCopied = 0;
      let actualRate = sampleRateHz;
      let actualCh: 1 | 2 = channels;

      while (decodedQueue.length > 0 && framesCopied < targetChunkFrames) {
        const head = decodedQueue[0]!;
        actualRate = head.sampleRate || sampleRateHz;
        actualCh = head.channels || channels;
        const headI16 = new Int16Array(head.pcmBuffer);
        const headFramesAvail = head.sampleFrames - partiallyConsumedOffsetFrames;
        const takeFrames = Math.min(headFramesAvail, targetChunkFrames - framesCopied);

        const srcStart = partiallyConsumedOffsetFrames * actualCh;
        const dstStart = framesCopied * actualCh;
        stagingI16.set(headI16.subarray(srcStart, srcStart + takeFrames * actualCh), dstStart);

        framesCopied += takeFrames;
        queuedFrames -= takeFrames;
        partiallyConsumedOffsetFrames += takeFrames;
        if (partiallyConsumedOffsetFrames >= head.sampleFrames) {
          decodedQueue.shift();
          partiallyConsumedOffsetFrames = 0;
        }
      }

      const isFinal = flushDone && packetCursor >= packets.length && queuedFrames === 0;
      const byteLen = framesCopied * actualCh * 2;
      return {
        sampleFrames: framesCopied,
        channels: actualCh,
        sampleRateHz: actualRate,
        format: AudioSampleFormat.PcmI16,
        isFinal,
        dataBytes: stagingBytes.subarray(0, byteLen),
      };
    },
    async rewind(): Promise<void> {
      packetCursor = 0;
      flushSent = false;
      flushDone = false;
      decodedQueue.length = 0;
      queuedFrames = 0;
      partiallyConsumedOffsetFrames = 0;
      workerError = null;
      if (worker) {
        worker.postMessage({ type: 'CLOSE' });
        worker.terminate();
        worker = null;
      }
      if (directSession) {
        directSession.close();
        directSession = null;
      }
      initDecoder();
    },
    close(): void {
      if (worker) {
        try {
          worker.postMessage({ type: 'CLOSE' });
        } catch {
          // ignore
        }
        worker.terminate();
        worker = null;
      }
      if (directSession) {
        directSession.close();
        directSession = null;
      }
      flushResolvers.clear();
      notifyWaiters();
    },
  };
}

/**
 * Zero-GC ping-pong streaming audio player supporting `.gab` byte-range IMA-ADPCM streaming
 * and WebCodecs Opus -> PCM_I16 decoding over a dedicated `2 × 256 KiB` slab pair.
 */
export class AudioStream {
  public readonly slot: number;
  public readonly assetIds: readonly [number, number];
  public readonly pingPongOffsets: readonly [number, number];
  public readonly halfByteLength: number;
  public readonly totalSlabBytes: number;
  public readonly channels: 1 | 2;
  public readonly sampleRateHz: number;
  public readonly loop: boolean;

  private readonly stagingBytes: Uint8Array;
  private readonly producer: StreamChunkProducer;
  private readonly bridge: StreamHostBridge;
  private readonly playOptions: PlayOptions;
  private readonly abortController = new AbortController();

  private activeHalf: 0 | 1 = 0;
  private activeVoiceId = 0;
  private activeFrames = 0;
  private activeDurationSec = 0;
  private activeElapsedSec = 0;
  private activeChunkIsFinal = false;

  private stagedHalf: 0 | 1 = 1;
  private stagedReady = false;
  private stagedFrames = 0;
  private stagedIsFinal = false;

  private refillInFlight = false;
  private waitingForStagedPlay = false;
  private activeVoicesPlaying = 0;
  private chunksCommitted = 0;
  private crossfadeCount = 0;
  private started = false;
  private stopped = false;
  private unloaded = false;
  private slabFreed = false;
  private eofReached = false;
  private endedResolved = false;
  private stopReason: VoiceEndReason = 'stopped';
  private pitchRatio = 1;

  public readonly ended: Promise<VoiceEndReason>;
  private resolveEnded!: (reason: VoiceEndReason) => void;

  private constructor(
    slot: number,
    assetIds: [number, number],
    pingPongOffsets: [number, number],
    halfByteLength: number,
    stagingBytes: Uint8Array,
    producer: StreamChunkProducer,
    bridge: StreamHostBridge,
    options: StreamOptions,
  ) {
    this.slot = slot;
    this.assetIds = assetIds;
    this.pingPongOffsets = pingPongOffsets;
    this.halfByteLength = halfByteLength;
    this.totalSlabBytes = ((halfByteLength + 63) & ~63) * 2;
    this.channels = producer.channels;
    this.sampleRateHz = producer.sampleRateHz;
    this.loop = Boolean(options.loop ?? options.looping ?? false);
    this.stagingBytes = stagingBytes;
    this.producer = producer;
    this.bridge = bridge;
    this.playOptions = {
      ...options,
      loop: false,
      looping: false,
    };
    this.pitchRatio = Math.max(0.125, Math.min(4.0, options.pitch ?? 1));
    this.ended = new Promise<VoiceEndReason>((res) => {
      this.resolveEnded = res;
    });
  }

  public static async create(
    source: StreamSource,
    bridge: StreamHostBridge,
    slotAllocator: StreamSlotAllocator,
    options: StreamOptions = {},
  ): Promise<AudioStream> {
    const slot = slotAllocator.allocate();
    const assetA = bridge.assetAllocator.allocate();
    let assetB: number;
    try {
      assetB = bridge.assetAllocator.allocate();
    } catch (err) {
      bridge.assetAllocator.release(assetA);
      slotAllocator.release(slot);
      throw err;
    }

    const halfBytes = STREAM_PING_PONG_HALF_BYTES;
    let offsets: [number, number];
    try {
      offsets = bridge.host.uploader.allocatePingPongPair(halfBytes);
    } catch (err) {
      bridge.assetAllocator.release(assetA);
      bridge.assetAllocator.release(assetB);
      slotAllocator.release(slot);
      throw err;
    }

    const totalPairBytes = ((halfBytes + 63) & ~63) * 2;
    const stagingBytes = new Uint8Array(halfBytes);
    let producer: StreamChunkProducer | null = null;

    try {
      if (isOpusStreamSource(source)) {
        producer = await createOpusChunkProducer(source, stagingBytes, options);
      } else {
        const adapter = toRangeAdapter(source);
        const probe = await adapter.readRange(0, 16, options.signal);
        if (hasMagic(probe, 0x4f, 0x67, 0x67, 0x53)) {
          // Ogg Opus stream auto-detected by "OggS" magic
          const full = adapter.totalBytes !== undefined
            ? await adapter.readRange(0, adapter.totalBytes, options.signal)
            : await adapter.readRange(0, 64 * 1024 * 1024, options.signal);
          producer = await createOpusChunkProducer(
            { codec: 'opus', bytes: full, workerFactory: options.workerFactory },
            stagingBytes,
            options,
          );
        } else {
          producer = await createGabChunkProducer(adapter, stagingBytes, options);
        }
      }

      const stream = new AudioStream(
        slot,
        [assetA, assetB],
        offsets,
        halfBytes,
        stagingBytes,
        producer,
        bridge,
        options,
      );

      // Stage Chunk 0 into Half A
      const ok = await stream.uploadNextChunkToHalf(0);
      if (!ok) {
        throw new Error('Audio stream source yielded zero frames');
      }
      stream.activeHalf = 0;
      stream.activeFrames = stream.stagedFrames;
      stream.activeDurationSec = stream.stagedFrames / stream.sampleRateHz;
      stream.activeChunkIsFinal = stream.stagedIsFinal;
      stream.stagedReady = false;

      if (options.autoplay !== false) {
        stream.start();
      }
      return stream;
    } catch (err) {
      producer?.close();
      bridge.host.uploader.freeSlab(offsets[0], totalPairBytes);
      bridge.assetAllocator.release(assetA);
      bridge.assetAllocator.release(assetB);
      slotAllocator.release(slot);
      throw err;
    }
  }

  public get chunkCountCommitted(): number {
    return this.chunksCommitted;
  }

  public get crossfadesExecuted(): number {
    return this.crossfadeCount;
  }

  public get isPlaying(): boolean {
    return this.started && !this.stopped && !this.eofReached;
  }

  public get isSlabFreed(): boolean {
    return this.slabFreed;
  }

  public get activeVoice(): number {
    return this.activeVoiceId;
  }

  public start(): number {
    if (this.stopped || this.unloaded) {
      throw new Error('Cannot start a stopped or unloaded AudioStream');
    }
    if (this.started && this.activeVoiceId !== 0) {
      return this.activeVoiceId;
    }
    this.started = true;
    this.activeElapsedSec = 0;
    this.launchHalfVoice(this.activeHalf, this.activeFrames, this.playOptions.fadeSamples ?? 32);
    return this.activeVoiceId;
  }

  public step(streamRefillMask: number, dtSeconds: number): void {
    if (!this.started || this.stopped || this.eofReached) {
      return;
    }

    if (this.activeVoiceId !== 0) {
      this.activeElapsedSec += Math.max(0, dtSeconds) * this.pitchRatio;
    }

    const maskNeedsRefill = (streamRefillMask & (1 << this.slot)) !== 0;
    const lowWatermarkReached =
      this.activeVoiceId !== 0 && this.activeDurationSec - this.activeElapsedSec <= 1.0;

    if (
      !this.refillInFlight &&
      !this.stagedReady &&
      (!this.activeChunkIsFinal || this.loop) &&
      (maskNeedsRefill || lowWatermarkReached)
    ) {
      const targetHalf: 0 | 1 = this.activeHalf === 0 ? 1 : 0;
      this.beginBackgroundRefill(targetHalf);
    }

    if (this.stagedReady && this.activeVoiceId !== 0) {
      const xfadeSec = STREAM_CROSSFADE_MS * 0.001;
      const handoffTimeSec = Math.max(0, this.activeDurationSec - xfadeSec);
      if (this.activeElapsedSec >= handoffTimeSec) {
        this.executeCrossfadeHandoff();
      }
    }
  }

  public stop(fadeSamples?: number): void {
    if (this.stopped) {
      return;
    }
    this.stopped = true;
    this.abortController.abort();
    this.producer.close();

    const stopFade = fadeSamples ?? Math.max(32, Math.round((STREAM_CROSSFADE_MS * 0.001) * this.sampleRateHz));
    if (this.activeVoiceId !== 0) {
      this.bridge.stopStreamVoice(this.activeVoiceId, stopFade);
      this.activeVoiceId = 0;
    }

    this.tryFinalizeCleanup(this.stopReason);
  }

  public unload(): void {
    if (this.unloaded) return;
    this.unloaded = true;
    this.stop();
  }

  private tryFinalizeCleanup(reason: VoiceEndReason): boolean {
    if (this.activeVoicesPlaying > 0 || this.refillInFlight) {
      return false;
    }
    this.releaseResources();
    if (!this.endedResolved) {
      this.endedResolved = true;
      this.resolveEnded(reason);
    }
    return true;
  }

  private launchHalfVoice(half: 0 | 1, frames: number, fadeSamples: number): void {
    const assetId = this.assetIds[half]!;
    this.activeHalf = half;
    this.activeFrames = frames;
    this.activeDurationSec = frames / this.sampleRateHz;
    this.activeElapsedSec = 0;

    const myAssetId = assetId;
    this.activeVoicesPlaying++;
    const launched = this.bridge.playStreamVoice(this.playOptions, {
      assetId: myAssetId,
      fadeSamples,
      onEnded: (endedVoiceId, reason) => {
        this.handleVoiceFinalized(endedVoiceId, reason);
      },
    });
    this.activeVoiceId = launched.voiceId;
  }

  private executeCrossfadeHandoff(): void {
    if (!this.stagedReady) return;
    const xfadeSamples = Math.max(16, Math.round((STREAM_CROSSFADE_MS * 0.001) * this.sampleRateHz));
    const prevVoice = this.activeVoiceId;
    if (prevVoice !== 0) {
      this.bridge.stopStreamVoice(prevVoice, xfadeSamples);
      this.activeVoiceId = 0;
    }

    const nextHalf = this.stagedHalf;
    const nextFrames = this.stagedFrames;
    this.activeChunkIsFinal = this.stagedIsFinal;
    this.stagedReady = false;
    this.waitingForStagedPlay = false;
    this.crossfadeCount++;
    this.launchHalfVoice(nextHalf, nextFrames, xfadeSamples);
  }

  private handleVoiceFinalized(endedVoiceId: number, reason: VoiceEndReason): void {
    this.activeVoicesPlaying = Math.max(0, this.activeVoicesPlaying - 1);
    if (reason === 'disposed') {
      this.stopReason = 'disposed';
    }

    if (this.stopped) {
      this.tryFinalizeCleanup(this.stopReason);
      return;
    }

    if (endedVoiceId === this.activeVoiceId) {
      this.activeVoiceId = 0;
      if (this.stagedReady) {
        this.executeCrossfadeHandoff();
        return;
      }
      if (this.refillInFlight) {
        this.waitingForStagedPlay = true;
        return;
      }
      if (!this.loop) {
        this.eofReached = true;
        this.producer.close();
        this.tryFinalizeCleanup(reason);
        return;
      }
    }
  }

  private beginBackgroundRefill(targetHalf: 0 | 1): void {
    this.refillInFlight = true;
    void this.uploadNextChunkToHalf(targetHalf)
      .then((loaded) => {
        this.refillInFlight = false;
        if (this.stopped) {
          this.tryFinalizeCleanup(this.stopReason);
          return;
        }
        if (!loaded) {
          if (this.waitingForStagedPlay && this.activeVoiceId === 0) {
            this.waitingForStagedPlay = false;
            this.eofReached = true;
            this.producer.close();
            this.tryFinalizeCleanup('eof');
          }
          return;
        }
        if (this.waitingForStagedPlay && this.activeVoiceId === 0) {
          this.executeCrossfadeHandoff();
        }
      })
      .catch(() => {
        this.refillInFlight = false;
        if (this.stopped) {
          this.tryFinalizeCleanup(this.stopReason);
          return;
        }
        if (this.waitingForStagedPlay && this.activeVoiceId === 0) {
          this.waitingForStagedPlay = false;
          this.eofReached = true;
          this.producer.close();
          this.tryFinalizeCleanup('eof');
        }
      });
  }

  private async uploadNextChunkToHalf(half: 0 | 1): Promise<boolean> {
    let chunk = await this.producer.pullNextChunk(this.abortController.signal);
    if (!chunk && this.loop && !this.stopped) {
      await this.producer.rewind();
      chunk = await this.producer.pullNextChunk(this.abortController.signal);
    }
    if (!chunk || this.stopped) {
      return false;
    }

    const effectiveFinal = chunk.isFinal && !this.loop;
    // Commit non-final chunks (or looped chunks) with `slot` so DSP raises `streamRefillMask`;
    // commit true EOF chunk with `0xff` so natural track end increments zero false underruns.
    const commitSlot = effectiveFinal ? 0xff : this.slot;
    const targetOffset = this.pingPongOffsets[half]!;
    const assetId = this.assetIds[half]!;

    if (chunk.format === AudioSampleFormat.ImaAdpcm) {
      await this.bridge.host.uploader.uploadImaAdpcmAsset({
        assetId,
        adpcmBlocks: chunk.dataBytes,
        sampleFrames: chunk.sampleFrames,
        channels: chunk.channels,
        sampleRateHz: chunk.sampleRateHz,
        loopStartFrame: 0,
        loopEndFrame: 0,
        streamSlot: commitSlot,
        targetSlabOffset: targetOffset,
      });
    } else if (chunk.format === AudioSampleFormat.PcmI16) {
      const i16View = new Int16Array(
        chunk.dataBytes.buffer,
        chunk.dataBytes.byteOffset,
        Math.floor(chunk.dataBytes.byteLength / 2),
      );
      await this.bridge.host.uploader.uploadPcmAsset({
        assetId,
        pcmData: i16View,
        channels: chunk.channels,
        sampleRateHz: chunk.sampleRateHz,
        loopStartFrame: 0,
        loopEndFrame: 0,
        streamSlot: commitSlot,
        targetSlabOffset: targetOffset,
      });
    } else {
      const f32View = new Float32Array(
        chunk.dataBytes.buffer,
        chunk.dataBytes.byteOffset,
        Math.floor(chunk.dataBytes.byteLength / 4),
      );
      await this.bridge.host.uploader.uploadPcmAsset({
        assetId,
        pcmData: f32View,
        channels: chunk.channels,
        sampleRateHz: chunk.sampleRateHz,
        loopStartFrame: 0,
        loopEndFrame: 0,
        streamSlot: commitSlot,
        targetSlabOffset: targetOffset,
      });
    }

    this.chunksCommitted++;
    this.stagedHalf = half;
    this.stagedFrames = chunk.sampleFrames;
    this.stagedIsFinal = effectiveFinal;
    this.stagedReady = true;
    return true;
  }

  private releaseResources(): void {
    if (this.slabFreed) return;
    this.slabFreed = true;
    this.bridge.host.uploader.freeSlab(this.pingPongOffsets[0], this.totalSlabBytes);
    this.bridge.assetAllocator.release(this.assetIds[0]);
    this.bridge.assetAllocator.release(this.assetIds[1]);
    this.bridge.onStreamDisposed(this);
  }
}
