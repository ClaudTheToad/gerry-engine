import {
  AudioPacketScratchEncoder,
  AudioSampleFormat,
  type CommitAssetParams,
} from './packets';
import type { TransferableMessagePortLike } from './transports';
import {
  PCM_CHUNK_ACK_OFFSET_WORDS,
  PCM_CHUNK_ACK_OK,
  PCM_CHUNK_HEADER_BYTES,
  PCM_CHUNK_MAX_PAYLOAD_BYTES,
  PCM_CHUNK_TOKEN_OFFSET_WORDS,
  PCM_CHUNK_TOTAL_BYTES,
  PCM_CHUNK_TRANSFER_MAGIC,
} from './worklet-processor';

export const DEFAULT_USER_SLAB_START_OFFSET = 2 * 1024 * 1024; // 2.0 MiB fallback before DSP_READY
export const DEFAULT_SLAB_CAPACITY_BYTES = 56 * 1024 * 1024; // 56.0 MiB static sample slab
export const MIN_USER_ASSET_ID = 8 as const;
export const MAX_USER_ASSET_ID = 511 as const;
export const IMA_ADPCM_BLOCK_FRAMES_CONST = 64 as const;
export const IMA_ADPCM_BLOCK_BYTES_CONST = 36 as const;
const CHUNK_POOL_SIZE = 4;

function align64(n: number): number {
  return (n + 63) & ~63;
}

export interface UploadedAudioBankHandle {
  readonly assetId: number;
  readonly slabByteOffset: number;
  readonly byteLength: number;
  readonly sampleFrames: number;
  readonly channels: 1 | 2;
  readonly sampleRateHz: number;
  readonly format: number;
}

interface PendingBufferWaiter {
  resolve: (buf: ArrayBuffer) => void;
  reject: (err: Error) => void;
}

interface PendingCommitAck {
  assetId: number;
  resolve: () => void;
  reject: (err: Error) => void;
}

/**
 * Zero-Lock Pooled `64 KiB` Transferable Page Uploader (`PcmBankUploader`).
 *
 * - Transfers decoded PCM (`Float32Array` / `Int16Array`) or 4:1 `IMA-ADPCM` (`Uint8Array`) banks
 *   from `AssetWorker` / Main Thread into `engine_audio_dsp.wasm`'s fixed `56 MiB` static sample slab
 *   using a recycled pool of `4 × 65,600 B` Transferable `ArrayBuffer`s (`0` GC growth, `0` locks).
 * - Embeds `opcode = 7 (CommitAsset)` on the final page and **awaits the worklet's commit-ack**
 *   in the recycled buffer header (`hdrU32[4] === PCM_CHUNK_ACK_OK`), eliminating Mode A SAB SPSC
 *   `PlayVoice` races against `MessagePort` IPC and failing fast if `dsp_commit_asset_direct` rejects.
 */
export class PcmBankUploader {
  private readonly port: TransferableMessagePortLike;
  private readonly pool: Array<ArrayBuffer>;
  private readonly waiters: Array<PendingBufferWaiter> = [];
  private readonly pendingCommitAcks = new Map<number, PendingCommitAck>();
  private readonly encoder = new AudioPacketScratchEncoder();
  private readonly boundReturnHandler: (data: unknown) => void;

  private slabCursorBytes: number;
  private readonly slabCapacityBytes: number;
  private nextCommitToken = 1;
  private hasUploadedAny = false;
  private disposed = false;

  public constructor(
    port: TransferableMessagePortLike,
    initialUserSlabOffset = DEFAULT_USER_SLAB_START_OFFSET,
    slabCapacityBytes = DEFAULT_SLAB_CAPACITY_BYTES,
  ) {
    this.port = port;
    this.slabCursorBytes = align64(initialUserSlabOffset);
    this.slabCapacityBytes = slabCapacityBytes;
    this.pool = [];
    for (let i = 0; i < CHUNK_POOL_SIZE; i++) {
      this.pool.push(new ArrayBuffer(PCM_CHUNK_TOTAL_BYTES));
    }

    this.boundReturnHandler = (data: unknown): void => {
      if (data instanceof ArrayBuffer && data.byteLength === PCM_CHUNK_TOTAL_BYTES) {
        const hdrU32 = new Uint32Array(data, 0, 16);
        const token = hdrU32[PCM_CHUNK_TOKEN_OFFSET_WORDS]! >>> 0;
        const ack = hdrU32[PCM_CHUNK_ACK_OFFSET_WORDS]! >>> 0;
        if (token !== 0) {
          hdrU32[PCM_CHUNK_TOKEN_OFFSET_WORDS] = 0;
          hdrU32[PCM_CHUNK_ACK_OFFSET_WORDS] = 0;
          const pending = this.pendingCommitAcks.get(token);
          if (pending) {
            this.pendingCommitAcks.delete(token);
            if (ack === PCM_CHUNK_ACK_OK) {
              pending.resolve();
            } else {
              pending.reject(
                new Error(
                  `AudioWorklet rejected CommitAsset for assetId=${pending.assetId} (ack=${ack})`,
                ),
              );
            }
          }
        }

        const nextWaiter = this.waiters.shift();
        if (nextWaiter) {
          nextWaiter.resolve(data);
        } else {
          this.pool.push(data);
        }
      }
    };

    if (typeof port.on === 'function') {
      port.on('message', this.boundReturnHandler);
    } else {
      port.onmessage = (ev: { data: unknown }) => this.boundReturnHandler(ev.data);
    }
  }

  public get allocatedBytes(): number {
    return this.slabCursorBytes;
  }

  public get pooledBufferCount(): number {
    return this.pool.length;
  }

  /**
   * Synchronizes the user slab cursor to `dsp_user_slab_offset()` returned by `DSP_READY`.
   * Before any user uploads occur, allows lowering below the `2 MiB` default (e.g. `~1.0 MiB` @ 48 kHz)
   * to reclaim slab space; once uploads have started, only raises to prevent overlaps.
   */
  public setUserSlabBaseOffset(offsetBytes: number): void {
    const aligned = align64(Math.max(0, offsetBytes));
    if (!this.hasUploadedAny || aligned > this.slabCursorBytes) {
      this.slabCursorBytes = aligned;
    }
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (typeof this.port.off === 'function') {
      this.port.off('message', this.boundReturnHandler);
    } else {
      this.port.onmessage = null;
    }
    const err = new Error('PcmBankUploader disposed before upload completed');
    while (this.waiters.length > 0) {
      this.waiters.shift()!.reject(err);
    }
    for (const [, pending] of this.pendingCommitAcks) {
      pending.reject(err);
    }
    this.pendingCommitAcks.clear();
    this.port.close?.();
  }

  private acquireChunkBuffer(): Promise<ArrayBuffer> {
    if (this.disposed) {
      return Promise.reject(new Error('PcmBankUploader has been disposed'));
    }
    const ready = this.pool.pop();
    if (ready) {
      return Promise.resolve(ready);
    }
    return new Promise<ArrayBuffer>((resolve, reject) => {
      this.waiters.push({ resolve, reject });
    });
  }

  private validateAssetId(assetId: number): void {
    if (!Number.isInteger(assetId) || assetId < MIN_USER_ASSET_ID || assetId > MAX_USER_ASSET_ID) {
      throw new RangeError(
        `User assetId (${assetId}) must be an integer in [${MIN_USER_ASSET_ID}, ${MAX_USER_ASSET_ID}] (0..7 are reserved built-in procedural SFX)`,
      );
    }
  }

  private async transferEncodedBytesAndAwaitCommit(params: {
    assetId: number;
    srcBytes: Uint8Array;
    sampleFrames: number;
    channels: 1 | 2;
    format: number;
    sampleRateHz: number;
    loopStartFrame: number;
    loopEndFrame: number;
    streamSlot: number;
  }): Promise<UploadedAudioBankHandle> {
    if (this.disposed) {
      throw new Error('PcmBankUploader has been disposed');
    }
    this.validateAssetId(params.assetId);
    if (params.sampleFrames <= 0 || !Number.isInteger(params.sampleFrames)) {
      throw new RangeError('upload requires at least 1 integer sample frame');
    }
    if (params.channels !== 1 && params.channels !== 2) {
      throw new RangeError(`channels must be 1 or 2, got ${String(params.channels)}`);
    }

    const totalBytes = params.srcBytes.byteLength;
    const prevCursor = this.slabCursorBytes;
    const startOffset = align64(prevCursor);
    const nextCursor = align64(startOffset + totalBytes);
    if (startOffset + totalBytes > this.slabCapacityBytes) {
      throw new RangeError(
        `Audio sample slab exhausted: need ${totalBytes} B at ${startOffset}, capacity ${this.slabCapacityBytes} B`,
      );
    }
    this.slabCursorBytes = nextCursor;
    const prevUploaded = this.hasUploadedAny;
    this.hasUploadedAny = true;

    const commitMeta: CommitAssetParams = {
      assetId: params.assetId,
      slabByteOffset: startOffset,
      sampleFrames: params.sampleFrames,
      loopStartFrame: params.loopStartFrame,
      loopEndFrame: params.loopEndFrame,
      sampleRateHz: params.sampleRateHz,
      channels: params.channels,
      format: params.format,
      streamSlot: params.streamSlot,
    };

    const rollbackCursor = (): void => {
      if (this.slabCursorBytes === nextCursor) {
        this.slabCursorBytes = prevCursor;
        this.hasUploadedAny = prevUploaded;
      }
    };

    let commitAckPromise: Promise<void> | null = null;
    let commitToken = 0;

    try {
      let sent = 0;
      while (sent < totalBytes) {
        const chunkLen = Math.min(PCM_CHUNK_MAX_PAYLOAD_BYTES, totalBytes - sent);
        const isFinalChunk = sent + chunkLen >= totalBytes;
        const pageBuf = await this.acquireChunkBuffer();

        const hdrU32 = new Uint32Array(pageBuf, 0, 16);
        hdrU32[0] = PCM_CHUNK_TRANSFER_MAGIC;
        hdrU32[1] = (startOffset + sent) >>> 0;
        hdrU32[2] = chunkLen >>> 0;
        hdrU32[3] = isFinalChunk ? 1 : 0;
        hdrU32[PCM_CHUNK_ACK_OFFSET_WORDS] = 0;
        hdrU32[PCM_CHUNK_TOKEN_OFFSET_WORDS] = 0;

        if (isFinalChunk) {
          commitToken = this.nextCommitToken++;
          if (this.nextCommitToken > 0x7fff_ffff) {
            this.nextCommitToken = 1;
          }
          hdrU32[PCM_CHUNK_TOKEN_OFFSET_WORDS] = commitToken >>> 0;
          const pktWords = this.encoder.encodeCommitAsset(commitMeta);
          for (let w = 0; w < 8; w++) {
            hdrU32[8 + w] = pktWords[w]!;
          }
          commitAckPromise = new Promise<void>((resolve, reject) => {
            this.pendingCommitAcks.set(commitToken, {
              assetId: params.assetId,
              resolve,
              reject,
            });
          });
        }

        const dstPayload = new Uint8Array(pageBuf, PCM_CHUNK_HEADER_BYTES, chunkLen);
        dstPayload.set(params.srcBytes.subarray(sent, sent + chunkLen));

        try {
          this.port.postMessage(pageBuf, [pageBuf]);
        } catch (err) {
          if (commitToken !== 0) {
            this.pendingCommitAcks.delete(commitToken);
          }
          if (pageBuf.byteLength === PCM_CHUNK_TOTAL_BYTES) {
            this.pool.push(pageBuf);
          }
          throw err;
        }
        sent += chunkLen;
      }

      if (commitAckPromise !== null) {
        await commitAckPromise;
      }
    } catch (err) {
      rollbackCursor();
      throw err;
    }

    return {
      assetId: params.assetId,
      slabByteOffset: startOffset,
      byteLength: totalBytes,
      sampleFrames: params.sampleFrames,
      channels: params.channels,
      sampleRateHz: params.sampleRateHz,
      format: params.format,
    };
  }

  /**
   * Uploads an interleaved `Float32Array` or `Int16Array` PCM asset in `<= 64 KiB` recycled
   * Transferable pages and awaits worklet `CommitAsset` acknowledgment before resolving.
   */
  public async uploadPcmAsset(params: {
    assetId: number;
    pcmData: Float32Array | Int16Array;
    channels: 1 | 2;
    sampleRateHz?: number;
    loopStartFrame?: number;
    loopEndFrame?: number;
    streamSlot?: number;
  }): Promise<UploadedAudioBankHandle> {
    const isInt16 = params.pcmData instanceof Int16Array;
    const format = isInt16 ? AudioSampleFormat.PcmI16 : AudioSampleFormat.PcmF32;
    const bytesPerSample = isInt16 ? 2 : 4;
    const sampleFrames = Math.floor(params.pcmData.length / params.channels);
    if (sampleFrames <= 0) {
      throw new RangeError('uploadPcmAsset requires at least 1 sample frame');
    }
    const totalBytes = sampleFrames * params.channels * bytesPerSample;
    const srcBytes = new Uint8Array(
      params.pcmData.buffer,
      params.pcmData.byteOffset,
      totalBytes,
    );

    return this.transferEncodedBytesAndAwaitCommit({
      assetId: params.assetId,
      srcBytes,
      sampleFrames,
      channels: params.channels,
      format,
      sampleRateHz: params.sampleRateHz ?? 48_000,
      loopStartFrame: params.loopStartFrame ?? 0,
      loopEndFrame: params.loopEndFrame ?? 0,
      streamSlot: params.streamSlot ?? 0xff,
    });
  }

  /**
   * Uploads a 4:1 compressed IMA-ADPCM asset (`36`-byte blocks per `64` frames per channel)
   * in `<= 64 KiB` recycled Transferable pages and awaits worklet `CommitAsset` acknowledgment.
   */
  public async uploadImaAdpcmAsset(params: {
    assetId: number;
    adpcmBlocks: Uint8Array;
    sampleFrames: number;
    channels: 1 | 2;
    sampleRateHz?: number;
    loopStartFrame?: number;
    loopEndFrame?: number;
    streamSlot?: number;
  }): Promise<UploadedAudioBankHandle> {
    if (params.sampleFrames <= 0 || !Number.isInteger(params.sampleFrames)) {
      throw new RangeError('uploadImaAdpcmAsset requires a positive integer sampleFrames');
    }
    const expectedBlocks = Math.ceil(params.sampleFrames / IMA_ADPCM_BLOCK_FRAMES_CONST);
    const requiredBytes = expectedBlocks * IMA_ADPCM_BLOCK_BYTES_CONST * params.channels;
    if (params.adpcmBlocks.byteLength < requiredBytes) {
      throw new RangeError(
        `uploadImaAdpcmAsset requires at least ${requiredBytes} B for ${params.sampleFrames} frames (${params.channels}ch), got ${params.adpcmBlocks.byteLength} B`,
      );
    }

    const srcBytes =
      params.adpcmBlocks.byteLength === requiredBytes
        ? params.adpcmBlocks
        : params.adpcmBlocks.subarray(0, requiredBytes);

    return this.transferEncodedBytesAndAwaitCommit({
      assetId: params.assetId,
      srcBytes,
      sampleFrames: params.sampleFrames,
      channels: params.channels,
      format: AudioSampleFormat.ImaAdpcm,
      sampleRateHz: params.sampleRateHz ?? 48_000,
      loopStartFrame: params.loopStartFrame ?? 0,
      loopEndFrame: params.loopEndFrame ?? 0,
      streamSlot: params.streamSlot ?? 0xff,
    });
  }
}

/**
 * Feature-detects off-main-thread WebCodecs `AudioDecoder` Opus support (Chrome 94+, Firefox 130+, Safari 26+).
 */
export async function supportsWebCodecsOpusDecoder(sampleRate = 48_000): Promise<boolean> {
  const g = globalThis as {
    AudioDecoder?: {
      isConfigSupported(cfg: {
        codec: string;
        sampleRate: number;
        numberOfChannels: number;
      }): Promise<{ supported?: boolean }>;
    };
  };
  if (typeof g.AudioDecoder === 'undefined') return false;
  try {
    const res = await g.AudioDecoder.isConfigSupported({
      codec: 'opus',
      sampleRate,
      numberOfChannels: 2,
    });
    return Boolean(res.supported);
  } catch {
    return false;
  }
}
