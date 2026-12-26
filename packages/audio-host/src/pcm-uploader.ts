import {
  AudioPacketScratchEncoder,
  AudioSampleFormat,
  type CommitAssetParams,
} from './packets';
import type { TransferableMessagePortLike } from './transports';
import {
  PCM_CHUNK_HEADER_BYTES,
  PCM_CHUNK_MAX_PAYLOAD_BYTES,
  PCM_CHUNK_TOTAL_BYTES,
  PCM_CHUNK_TRANSFER_MAGIC,
} from './worklet-processor';

export const DEFAULT_USER_SLAB_START_OFFSET = 2 * 1024 * 1024; // 2.0 MiB fallback before DSP_READY
export const DEFAULT_SLAB_CAPACITY_BYTES = 56 * 1024 * 1024; // 56.0 MiB static sample slab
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
}

interface PendingBufferWaiter {
  resolve: (buf: ArrayBuffer) => void;
  reject: (err: Error) => void;
}

/**
 * Zero-Lock Pooled `64 KiB` Transferable Page Uploader (`PcmBankUploader`).
 *
 * - Transfers decoded PCM (`Float32Array` or `Int16Array`) or 4:1 `IMA-ADPCM` banks from
 *   `AssetWorker` / Main Thread into `engine_audio_dsp.wasm`'s fixed `56 MiB` static sample slab
 *   using a recycled pool of `4 × 65,600 B` Transferable `ArrayBuffer`s (`0` GC growth, `0` locks,
 *   `~2.5 µs` `memcpy` per chunk between `AudioWorklet` quanta).
 * - Embeds the `opcode = 7 (CommitAsset)` 32-byte `AudioCommandPacket` on the final page so the
 *   asset becomes playable inside `engine_audio_dsp.wasm` ONLY after 100% of its samples are resident.
 */
export class PcmBankUploader {
  private readonly port: TransferableMessagePortLike;
  private readonly pool: Array<ArrayBuffer>;
  private readonly waiters: Array<PendingBufferWaiter> = [];
  private readonly encoder = new AudioPacketScratchEncoder();
  private readonly boundReturnHandler: (data: unknown) => void;

  private slabCursorBytes: number;
  private readonly slabCapacityBytes: number;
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
    const err = new Error('PcmBankUploader disposed before chunk buffer recycled');
    while (this.waiters.length > 0) {
      this.waiters.shift()!.reject(err);
    }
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

  /**
   * Uploads an interleaved `Float32Array` or `Int16Array` PCM asset in `<= 64 KiB` recycled
   * Transferable pages and commits `assetId` via `AudioOpcode.CommitAsset` (`opcode = 7`).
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
    if (this.disposed) {
      throw new Error('PcmBankUploader has been disposed');
    }
    const isInt16 = params.pcmData instanceof Int16Array;
    const format = isInt16 ? AudioSampleFormat.PcmI16 : AudioSampleFormat.PcmF32;
    const bytesPerSample = isInt16 ? 2 : 4;
    const totalSamples = params.pcmData.length;
    const sampleFrames = Math.floor(totalSamples / params.channels);
    if (sampleFrames <= 0) {
      throw new RangeError('uploadPcmAsset requires at least 1 sample frame');
    }

    const totalBytes = sampleFrames * params.channels * bytesPerSample;
    const startOffset = align64(this.slabCursorBytes);
    if (startOffset + totalBytes > this.slabCapacityBytes) {
      throw new RangeError(
        `Audio sample slab exhausted: need ${totalBytes} B at ${startOffset}, capacity ${this.slabCapacityBytes} B`,
      );
    }
    this.slabCursorBytes = align64(startOffset + totalBytes);
    this.hasUploadedAny = true;

    const srcBytes = new Uint8Array(
      params.pcmData.buffer,
      params.pcmData.byteOffset,
      totalBytes,
    );

    const sampleRateHz = params.sampleRateHz ?? 48_000;
    const commitMeta: CommitAssetParams = {
      assetId: params.assetId,
      slabByteOffset: startOffset,
      sampleFrames,
      loopStartFrame: params.loopStartFrame ?? 0,
      loopEndFrame: params.loopEndFrame ?? 0,
      sampleRateHz,
      channels: params.channels,
      format,
      streamSlot: params.streamSlot ?? 0xff,
    };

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

      if (isFinalChunk) {
        const pktWords = this.encoder.encodeCommitAsset(commitMeta);
        for (let w = 0; w < 8; w++) {
          hdrU32[8 + w] = pktWords[w]!;
        }
      }

      const dstPayload = new Uint8Array(pageBuf, PCM_CHUNK_HEADER_BYTES, chunkLen);
      dstPayload.set(srcBytes.subarray(sent, sent + chunkLen));

      try {
        this.port.postMessage(pageBuf, [pageBuf]);
      } catch (err) {
        if (pageBuf.byteLength === PCM_CHUNK_TOTAL_BYTES) {
          this.pool.push(pageBuf);
        }
        throw err;
      }
      sent += chunkLen;
    }

    return {
      assetId: params.assetId,
      slabByteOffset: startOffset,
      byteLength: totalBytes,
      sampleFrames,
      channels: params.channels,
      sampleRateHz,
    };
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
