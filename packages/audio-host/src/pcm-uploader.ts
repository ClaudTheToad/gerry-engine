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

export const DEFAULT_USER_SLAB_START_OFFSET = 4_718_592; // 4.5 MiB fallback before DSP_READY (safe up to 192 kHz)
export const DEFAULT_SLAB_CAPACITY_BYTES = 56 * 1024 * 1024; // 56.0 MiB static sample slab
export const DEFAULT_UPLOAD_TIMEOUT_MS = 10_000 as const;
export const MIN_USER_ASSET_ID = 8 as const;
export const MAX_USER_ASSET_ID = 511 as const;
export const MIN_ASSET_SAMPLE_RATE_HZ = 8_000 as const;
export const MAX_ASSET_SAMPLE_RATE_HZ = 192_000 as const;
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
  timer?: ReturnType<typeof setTimeout>;
}

interface PendingCommitAck {
  assetId: number;
  resolve: () => void;
  reject: (err: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
}

/**
 * Zero-Lock Pooled `64 KiB` Transferable Page Uploader (`PcmBankUploader`).
 *
 * - Transfers decoded PCM (`Float32Array` / `Int16Array`) or 4:1 `IMA-ADPCM` (`Uint8Array`) banks
 *   from `AssetWorker` / Main Thread into `gerry_audio_dsp.wasm`'s fixed `56 MiB` static sample slab
 *   using a recycled pool of `4 × 65,600 B` Transferable `ArrayBuffer`s (`0` GC growth, `0` locks).
 * - Embeds `opcode = 7 (CommitAsset)` on the final page and **awaits the worklet's commit-ack**
 *   in the recycled buffer header (`hdrU32[4] === PCM_CHUNK_ACK_OK`), eliminating Mode A SAB SPSC
 *   `PlayVoice` races against `MessagePort` IPC and failing fast if `dsp_commit_asset_direct` rejects.
 * - Supports explicit `targetSlabOffset` for zero-growth circular streaming slot refills and
 *   per-upload/default timeouts across both pool buffer acquisition and commit acknowledgment.
 */
export class PcmBankUploader {
  private readonly port: TransferableMessagePortLike;
  private readonly pool: Array<ArrayBuffer>;
  private readonly waiters: Array<PendingBufferWaiter> = [];
  private readonly pendingCommitAcks = new Map<number, PendingCommitAck>();
  private readonly inFlightSlabRanges: Array<{ start: number; end: number }> = [];
  private readonly encoder = new AudioPacketScratchEncoder();
  private readonly boundReturnHandler: (data: unknown) => void;

  private userSlabBaseOffset: number;
  private slabCursorBytes: number;
  private slabCapacityBytes: number;
  private readonly defaultTimeoutMs: number;
  private nextCommitToken = 1;
  private hasUploadedAny = false;
  private disposed = false;
  private faultError: Error | null = null;

  public constructor(
    port: TransferableMessagePortLike,
    initialUserSlabOffset: number = DEFAULT_USER_SLAB_START_OFFSET,
    slabCapacityBytes: number = DEFAULT_SLAB_CAPACITY_BYTES,
    defaultTimeoutMs: number = DEFAULT_UPLOAD_TIMEOUT_MS,
  ) {
    this.port = port;
    this.userSlabBaseOffset = align64(Math.max(0, initialUserSlabOffset));
    this.slabCursorBytes = this.userSlabBaseOffset;
    this.slabCapacityBytes = slabCapacityBytes;
    this.defaultTimeoutMs = defaultTimeoutMs;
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
            if (pending.timer !== undefined) {
              clearTimeout(pending.timer);
            }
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
          if (nextWaiter.timer !== undefined) {
            clearTimeout(nextWaiter.timer);
          }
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

  public get minUserSlabOffset(): number {
    return this.userSlabBaseOffset;
  }

  public get pooledBufferCount(): number {
    return this.pool.length;
  }

  /**
   * Synchronizes the user slab base & cursor to `dsp_user_slab_offset()` returned by `DSP_READY`.
   * Before any user uploads occur, allows lowering below the `4.5 MiB` default (e.g. `~1.0 MiB` @ 48 kHz)
   * to reclaim slab space; once uploads have started, only raises `slabCursorBytes` to prevent overlaps.
   */
  public setUserSlabBaseOffset(offsetBytes: number): void {
    const aligned = align64(Math.max(0, offsetBytes));
    this.userSlabBaseOffset = aligned;
    if (!this.hasUploadedAny || aligned > this.slabCursorBytes) {
      this.slabCursorBytes = aligned;
    }
  }

  public setSlabCapacityBytes(capacityBytes: number): void {
    if (Number.isFinite(capacityBytes) && capacityBytes > 0) {
      this.slabCapacityBytes = capacityBytes >>> 0;
    }
  }

  /**
   * Reserves two non-overlapping 64-byte-aligned ping-pong slab offsets `[offsetA, offsetB]`
   * sized for `slotByteLength` bytes each.
   *
   * Live streaming refills (`streamSlot` `0..=31`) MUST alternate across a ping-pong pair of
   * `(targetSlabOffset, assetId)` slots so async 64 KiB `MessagePort` page writes never overwrite
   * PCM memory currently being read by an active playing voice between `process()` quanta!
   */
  public allocatePingPongPair(slotByteLength: number): [number, number] {
    if (!Number.isSafeInteger(slotByteLength) || slotByteLength <= 0) {
      throw new RangeError(`slotByteLength (${slotByteLength}) must be a positive integer`);
    }
    const stride = align64(slotByteLength);
    const offsetA = align64(this.slabCursorBytes);
    const offsetB = offsetA + stride;
    const end = offsetB + stride;
    if (end > this.slabCapacityBytes) {
      throw new RangeError(
        `Audio sample slab exhausted: need ${stride * 2} B for ping-pong pair at ${offsetA}, capacity ${this.slabCapacityBytes} B`,
      );
    }
    this.slabCursorBytes = end;
    this.hasUploadedAny = true;
    return [offsetA, offsetB];
  }

  /**
   * Immediately rejects all in-flight pool-waiters and commit-acks (e.g. on `processorerror`),
   * ensuring callers never hang forever if the AudioWorklet thread crashes.
   * When `permanent` is `true` (e.g. fatal `processorerror`), also records the fault so
   * mid-microtask or subsequent uploads fail fast instead of posting to a dead AudioWorklet.
   */
  public abortPending(reason: Error, permanent = false): void {
    if (permanent && this.faultError === null) {
      this.faultError = reason;
    }
    while (this.waiters.length > 0) {
      const w = this.waiters.shift()!;
      if (w.timer !== undefined) {
        clearTimeout(w.timer);
      }
      w.reject(reason);
    }
    for (const [, pending] of this.pendingCommitAcks) {
      if (pending.timer !== undefined) {
        clearTimeout(pending.timer);
      }
      pending.reject(reason);
    }
    this.pendingCommitAcks.clear();
  }

  public dispose(reason?: Error): void {
    if (this.disposed) return;
    this.disposed = true;
    if (typeof this.port.off === 'function') {
      this.port.off('message', this.boundReturnHandler);
    } else {
      this.port.onmessage = null;
    }
    this.abortPending(reason ?? new Error('PcmBankUploader disposed before upload completed'));
    this.port.close?.();
  }

  private acquireChunkBuffer(timeoutMs: number): Promise<ArrayBuffer> {
    if (this.disposed) {
      return Promise.reject(new Error('PcmBankUploader has been disposed'));
    }
    if (this.faultError !== null) {
      return Promise.reject(this.faultError);
    }
    const ready = this.pool.pop();
    if (ready) {
      return Promise.resolve(ready);
    }
    return new Promise<ArrayBuffer>((resolve, reject) => {
      const waiter: PendingBufferWaiter = { resolve, reject };
      if (timeoutMs > 0 && Number.isFinite(timeoutMs)) {
        waiter.timer = setTimeout(() => {
          const idx = this.waiters.indexOf(waiter);
          if (idx >= 0) {
            this.waiters.splice(idx, 1);
          }
          reject(
            new Error(
              `Timed out after ${timeoutMs}ms waiting for recycled PCM transfer buffer from AudioWorklet`,
            ),
          );
        }, timeoutMs);
      }
      this.waiters.push(waiter);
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
    targetSlabOffset?: number;
    timeoutMs?: number;
  }): Promise<UploadedAudioBankHandle> {
    if (this.disposed) {
      throw new Error('PcmBankUploader has been disposed');
    }
    if (this.faultError !== null) {
      throw this.faultError;
    }
    this.validateAssetId(params.assetId);
    if (params.sampleFrames <= 0 || !Number.isInteger(params.sampleFrames)) {
      throw new RangeError('upload requires at least 1 integer sample frame');
    }
    if (params.channels !== 1 && params.channels !== 2) {
      throw new RangeError(`channels must be 1 or 2, got ${String(params.channels)}`);
    }
    if (
      !Number.isFinite(params.sampleRateHz) ||
      params.sampleRateHz < MIN_ASSET_SAMPLE_RATE_HZ ||
      params.sampleRateHz > MAX_ASSET_SAMPLE_RATE_HZ
    ) {
      throw new RangeError(
        `sampleRateHz (${params.sampleRateHz}) must be within [${MIN_ASSET_SAMPLE_RATE_HZ}, ${MAX_ASSET_SAMPLE_RATE_HZ}]`,
      );
    }
    if (
      !Number.isInteger(params.loopStartFrame) ||
      !Number.isInteger(params.loopEndFrame) ||
      params.loopStartFrame < 0 ||
      params.loopEndFrame < 0
    ) {
      throw new RangeError(
        `loopStartFrame (${params.loopStartFrame}) and loopEndFrame (${params.loopEndFrame}) must be non-negative integers`,
      );
    }
    if (params.loopEndFrame === 0) {
      if (params.loopStartFrame >= params.sampleFrames) {
        throw new RangeError(
          `loopStartFrame (${params.loopStartFrame}) must be < sampleFrames (${params.sampleFrames})`,
        );
      }
    } else if (
      params.loopEndFrame > params.sampleFrames ||
      params.loopStartFrame >= params.loopEndFrame
    ) {
      throw new RangeError(
        `Invalid loop range [${params.loopStartFrame}, ${params.loopEndFrame}) for sampleFrames=${params.sampleFrames}`,
      );
    }
    if (
      !Number.isInteger(params.streamSlot) ||
      (params.streamSlot !== 0xff && (params.streamSlot < 0 || params.streamSlot > 31))
    ) {
      throw new RangeError(
        `streamSlot (${params.streamSlot}) must be in [0, 31] or 0xff (non-streaming)`,
      );
    }

    const totalBytes = params.srcBytes.byteLength;
    const isFixedOffset = params.targetSlabOffset !== undefined;
    const prevCursor = this.slabCursorBytes;
    let startOffset: number;
    let nextCursor = prevCursor;

    if (isFixedOffset) {
      const target = params.targetSlabOffset!;
      if (
        !Number.isSafeInteger(target) ||
        target < this.userSlabBaseOffset ||
        (target & 63) !== 0
      ) {
        throw new RangeError(
          `targetSlabOffset (${target}) must be 64-byte aligned and >= userSlabBaseOffset (${this.userSlabBaseOffset})`,
        );
      }
      if (target + totalBytes > this.slabCapacityBytes) {
        throw new RangeError(
          `targetSlabOffset range [${target}..${target + totalBytes}) exceeds slab capacity (${this.slabCapacityBytes} B)`,
        );
      }
      const targetEnd = target + totalBytes;
      for (const active of this.inFlightSlabRanges) {
        if (target < active.end && targetEnd > active.start) {
          throw new RangeError(
            `targetSlabOffset range [${target}..${targetEnd}) overlaps an in-flight upload [${active.start}..${active.end}); use allocatePingPongPair() for concurrent double-buffered streaming refills`,
          );
        }
      }
      startOffset = target;
    } else {
      startOffset = align64(prevCursor);
      nextCursor = align64(startOffset + totalBytes);
      if (startOffset + totalBytes > this.slabCapacityBytes) {
        throw new RangeError(
          `Audio sample slab exhausted: need ${totalBytes} B at ${startOffset}, capacity ${this.slabCapacityBytes} B`,
        );
      }
      this.slabCursorBytes = nextCursor;
    }

    const activeRange = { start: startOffset, end: startOffset + totalBytes };
    this.inFlightSlabRanges.push(activeRange);

    const prevUploaded = this.hasUploadedAny;
    this.hasUploadedAny = true;

    const effectiveTimeoutMs = params.timeoutMs ?? this.defaultTimeoutMs;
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
      if (!isFixedOffset && this.slabCursorBytes === nextCursor) {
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
        const pageBuf = await this.acquireChunkBuffer(effectiveTimeoutMs);
        if (this.disposed || this.faultError !== null) {
          this.pool.push(pageBuf);
          throw this.faultError ?? new Error('PcmBankUploader has been disposed');
        }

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
          const activeToken = commitToken;
          commitAckPromise = new Promise<void>((resolve, reject) => {
            const entry: PendingCommitAck = {
              assetId: params.assetId,
              resolve,
              reject,
            };
            if (effectiveTimeoutMs > 0 && Number.isFinite(effectiveTimeoutMs)) {
              entry.timer = setTimeout(() => {
                this.pendingCommitAcks.delete(activeToken);
                reject(
                  new Error(
                    `Timed out after ${effectiveTimeoutMs}ms waiting for AudioWorklet CommitAsset ack (assetId=${params.assetId})`,
                  ),
                );
              }, effectiveTimeoutMs);
            }
            this.pendingCommitAcks.set(activeToken, entry);
          });
        }

        const dstPayload = new Uint8Array(pageBuf, PCM_CHUNK_HEADER_BYTES, chunkLen);
        dstPayload.set(params.srcBytes.subarray(sent, sent + chunkLen));

        try {
          this.port.postMessage(pageBuf, [pageBuf]);
        } catch (err) {
          if (commitToken !== 0) {
            const entry = this.pendingCommitAcks.get(commitToken);
            if (entry?.timer !== undefined) {
              clearTimeout(entry.timer);
            }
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
    } finally {
      const idx = this.inFlightSlabRanges.indexOf(activeRange);
      if (idx >= 0) {
        this.inFlightSlabRanges.splice(idx, 1);
      }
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
   *
   * **Double-Buffering Contract**: For live streaming refills (`streamSlot` `0..=31`), reserve a
   * ping-pong pair via `allocatePingPongPair()` and alternate `(targetSlabOffset, assetId)` so
   * async 64 KiB page transfers never overwrite PCM currently being read by a playing voice.
   * Only reuse a single `targetSlabOffset` once playback of that region has stopped.
   */
  public async uploadPcmAsset(params: {
    assetId: number;
    pcmData: Float32Array | Int16Array;
    channels: 1 | 2;
    sampleRateHz?: number;
    loopStartFrame?: number;
    loopEndFrame?: number;
    streamSlot?: number;
    targetSlabOffset?: number;
    timeoutMs?: number;
  }): Promise<UploadedAudioBankHandle> {
    const isFloat32 = params.pcmData instanceof Float32Array;
    const isInt16 = params.pcmData instanceof Int16Array;
    if (!isFloat32 && !isInt16) {
      throw new TypeError('uploadPcmAsset requires pcmData to be a Float32Array or Int16Array');
    }
    if (params.channels !== 1 && params.channels !== 2) {
      throw new RangeError(`channels must be 1 or 2, got ${String(params.channels)}`);
    }
    if (params.channels === 2 && (params.pcmData.length & 1) !== 0) {
      throw new RangeError(
        `Stereo uploadPcmAsset requires an even sample count, got ${params.pcmData.length}`,
      );
    }

    const format = isInt16 ? AudioSampleFormat.PcmI16 : AudioSampleFormat.PcmF32;
    const bytesPerSample = isInt16 ? 2 : 4;
    const sampleFrames = params.pcmData.length / params.channels;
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
      targetSlabOffset: params.targetSlabOffset,
      timeoutMs: params.timeoutMs,
    });
  }

  /**
   * Uploads a 4:1 compressed IMA-ADPCM asset (`36`-byte blocks per `64` frames per channel)
   * in `<= 64 KiB` recycled Transferable pages and awaits worklet `CommitAsset` acknowledgment.
   *
   * **Double-Buffering Contract**: For live streaming refills (`streamSlot` `0..=31`), alternate
   * across a `allocatePingPongPair()` slab pair so active playback is never torn mid-transfer.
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
    targetSlabOffset?: number;
    timeoutMs?: number;
  }): Promise<UploadedAudioBankHandle> {
    if (!(params.adpcmBlocks instanceof Uint8Array)) {
      throw new TypeError('uploadImaAdpcmAsset requires adpcmBlocks to be a Uint8Array');
    }
    if (params.channels !== 1 && params.channels !== 2) {
      throw new RangeError(`channels must be 1 or 2, got ${String(params.channels)}`);
    }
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
      targetSlabOffset: params.targetSlabOffset,
      timeoutMs: params.timeoutMs,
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
