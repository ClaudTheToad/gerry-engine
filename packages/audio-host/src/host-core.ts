import {
  AUDIO_BUS_COUNT,
  AUDIO_BUS_MASTER,
  AUDIO_CAP_ABI_LAYOUT_HASH,
  AUDIO_CAP_FDN_REVERB8,
  AUDIO_CAP_FDN_SILENCE_FASTPATH,
  AUDIO_CAP_GAIN_Q2_14,
  AUDIO_CAP_PITCH_Q4_12,
  AUDIO_CAP_SIMD128,
  AUDIO_CAP_TELEMETRY_V4,
  AUDIO_CAP_VOICE_EXT,
  AUDIO_GAIN_Q2_14_ONE,
  AUDIO_OP_SET_VOICE_EXT,
  AUDIO_PARAM_BUS_LPF_AMBIENCE,
  AUDIO_PARAM_BUS_LPF_COMBAT,
  AUDIO_PARAM_BUS_LPF_CRITICAL,
  AUDIO_PARAM_BUS_LPF_DIALOGUE,
  AUDIO_PARAM_BUS_LPF_HZ_BASE,
  AUDIO_PARAM_BUS_LPF_MUSIC,
  AUDIO_PITCH_Q4_12_ONE,
  AUDIO_SPSC_CAPACITY,
  AUDIO_SPSC_HEADER_BYTES,
  AUDIO_SPSC_TOTAL_BYTES,
  AUDIO_TRANSFER_ABI_MAJOR_MASK,
  AUDIO_TRANSFER_ABI_MAJOR_SHIFT,
  AUDIO_TRANSFER_BATCH_BYTE_OFFSETS,
  AUDIO_TRANSFER_BATCH_CAPACITY,
  AUDIO_TRANSFER_BATCH_HEADER_BYTES,
  AUDIO_TRANSFER_BATCH_TOTAL_BYTES,
  AUDIO_TRANSFER_FLAG_REVERB_ACTIVE,
  AUDIO_TRANSFER_FLAG_TELEMETRY_PROBE,
  AUDIO_VOICE_ENDED_RING_CAPACITY,
  AUDIO_VOICE_ENDED_RING_MASK,
  AUDIO_VOICE_EXT_FLAG_CONE,
  AUDIO_VOICE_EXT_FLAG_DOPPLER,
  AUDIO_VOICE_EXT_FLAG_LISTENER_VEL,
  AUDIO_VOICE_EXT_FLAG_REVERB_PRESET,
  AUDIO_VOICE_EXT_FLAG_START_OFFSET,
  AUDIO_WASM_INBOX_CAPACITY,
  AUDIO_WASM_MEMORY_BYTES,
  AUDIO_WASM_MEMORY_PAGES,
  AudioOpcode,
  DSP_ABI_LAYOUT_HASH,
  DSP_ABI_LAYOUT_HASH_HI,
  DSP_ABI_LAYOUT_HASH_LO,
  DSP_ABI_VERSION,
  DSP_ABI_VERSION_MAJOR,
  DSP_ABI_VERSION_MINOR,
} from './abi.generated';
import {
  AudioBusId,
  AudioPacketScratchEncoder,
  AudioParamId,
  AudioReverbPreset,
  AudioSampleFormat,
  BuiltinProceduralAssetId,
  type CommitAssetParams,
  DEFAULT_SLAB_CAPACITY_BYTES,
  DEFAULT_UPLOAD_TIMEOUT_MS,
  DEFAULT_USER_SLAB_START_OFFSET,
  IMA_ADPCM_BLOCK_BYTES_CONST,
  IMA_ADPCM_BLOCK_FRAMES_CONST,
  MAX_ASSET_SAMPLE_RATE_HZ,
  MAX_USER_ASSET_ID,
  MIN_ASSET_SAMPLE_RATE_HZ,
  MIN_USER_ASSET_ID,
  type PlayVoiceParams,
  type SetParamParams,
  type SetVoiceExtParams,
  type UpdateVoiceSpatialParams,
  packAudioGainQ2_14,
  packAudioPitchQ4_12,
  unpackAudioGainQ2_14,
  unpackAudioPitchQ4_12,
} from './packets';
import type {
  PcmBankUploader,
  SlabAllocatorStats,
  SlabFreeBlock,
  UploadedAudioBankHandle,
} from './pcm-uploader';
import {
  type AudioCommandTransport,
  type AudioTelemetrySnapshot,
  SabSpscAudioTransport,
  type TransferableMessagePortLike,
  TransferablePoolAudioTransport,
  type VoiceEndedRangeResult,
  createEmptyAudioTelemetry,
  createOptimalAudioTransport,
  f32ToU32Bits,
  isSabHostSuspended,
  readSabAudioTelemetry,
  readSabVoiceEndedRange,
  setSabHostSuspendedFlag,
  u32BitsToF32,
  validateAudioSpscRingSab,
} from './transports';
import {
  type AudioDspWasmExports,
  type AudioDspWasmSource,
  type CompiledAudioDspSource,
  LITE_WASM_MIN_MEMORY_BYTES,
  compileAudioDspModule,
  compileAudioDspModuleWithBytes,
  fetchAudioDspWasmBytes,
  instantiateAudioDspSync,
} from './wasm-loader';
import type { AudioDspProfile } from './wasm-url';
import {
  AUDIO_QUANTUM_FRAMES_CONST,
  ENGINE_AUDIO_WORKLET_PROCESSOR_NAME,
  PCM_CHUNK_ACK_OFFSET_WORDS,
  PCM_CHUNK_ACK_OK,
  PCM_CHUNK_ACK_REJECTED,
  PCM_CHUNK_HEADER_BYTES,
  PCM_CHUNK_MAX_PAYLOAD_BYTES,
  PCM_CHUNK_TOKEN_OFFSET_WORDS,
  PCM_CHUNK_TOTAL_BYTES,
  PCM_CHUNK_TRANSFER_MAGIC,
} from './worklet-constants';
import type {
  WorkletControlMessage,
  WorkletDspErrorMessage,
  WorkletDspReadyMessage,
  WorkletInitMessage,
  WorkletShutdownMessage,
  WorkletSuspendedMessage,
} from './worklet-processor';


function align64(n: number): number {
  return (n + 63) & ~63;
}

export interface AudioEngineHostOptions {
  /** Wasm binary URL/bytes/Response. Omit to load the default packaged binary for `profile`. */
  wasmUrlOrSource?: AudioDspWasmSource;
  /** Slab memory profile (`'full'` = 56 MiB / 64 MiB Wasm; `'lite'` = 16 MiB mobile slab). Defaults `'full'`. */
  profile?: AudioDspProfile;
  /** Optional external `AudioContext` owned by the caller (never closed by `close()`/`dispose()`). */
  context?: AudioContext;
  /** Optional destination node on `context` (defaults to `context.destination`). */
  destination?: AudioNode;
  /** Optional explicit AudioContext sample rate when `AudioEngineHost` creates the `AudioContext`. */
  sampleRate?: number;
  latencyHint?: AudioContextLatencyCategory | number;
  forceTransferableFallback?: boolean;
  /** Optional custom worklet URL override; defaults to standard ESM `AUDIO_WORKLET_MODULE_URL`. */
  workletModuleUrl?: string | URL;
  /** Max milliseconds to wait for `DSP_READY` handshake from AudioWorklet (default `5000`). */
  readyTimeoutMs?: number;
  /**
   * When `true`, eagerly imports and instantiates `PcmBankUploader` during `AudioEngineHost.create()`.
   * Defaults to `false` so Mode A games without PCM uploads avoid loading `pcm-uploader` until needed.
   */
  preloadUploader?: boolean;
  /** Optional callback invoked if the AudioWorklet thread crashes (`processorerror`) or reports a post-init `DSP_ERROR`. */
  onProcessorError?: (err: Error) => void;
  /** Optional callback invoked when `voiceEndedSeq` advances on telemetry polls. */
  onVoiceEnded?: (voiceId: number, seq: number) => void;
}

/**
 * Browser `AudioContext` + `AudioWorkletNode` Lifecycle Coordinator (`AudioEngineHost`).
 *
 * - Compiles `gerry_audio_dsp.wasm` off the audio thread via single-fetch `WebAssembly.compileStreaming`.
 * - Loads the CSP-safe Vite 8 bundled `worklet-entry.ts` ES module (zero `blob:` URLs).
 * - Automatically selects Mode A (`66,048 B` `SharedArrayBuffer` SPSC ring) when `crossOriginIsolated`
 *   is active, or gracefully falls back to Mode B (`4 × 4,224 B` Zero-GC Transferable `ArrayBuffer` pool).
 * - Fail-fast `DSP_READY` / `DSP_ERROR` / `processorerror` / timeout handshake (never returns a silently dead host!).
 * - Propagates autoplay-suspended state via atomic SAB `hostFlags` (even after `detachSabProducer()`)
 *   and cleanly terminates `process()` via `SHUTDOWN`.
 * - Lazily loads `PcmBankUploader` on first asset upload / `ensureUploader()` / `getUploader()`
 *   unless `preloadUploader: true` is passed.
 */
export class AudioEngineHost {
  private static defaultWorkletUrl: string | undefined;
  private static defaultResolveWasmUrl: ((profile: AudioDspProfile) => string) | undefined;

  /** Registers entry-local default worklet and Wasm URLs so shared chunks stay URL-relative-safe. */
  public static configureDefaultUrls(
    workletModuleUrl: string,
    resolveWasmUrl: (profile: AudioDspProfile) => string,
  ): void {
    AudioEngineHost.defaultWorkletUrl = workletModuleUrl;
    AudioEngineHost.defaultResolveWasmUrl = resolveWasmUrl;
  }

  public readonly context: AudioContext;
  public readonly workletNode: AudioWorkletNode;
  public readonly transport: AudioCommandTransport;
  public readonly encoder = new AudioPacketScratchEncoder();
  public userSlabOffset: number;
  public slabCapacityBytes: number;
  public readonly ownsContext: boolean;

  private readonly sabTelemetryView: Uint32Array | null;
  private readonly assetPort1: MessagePort | null;
  private readonly stateChangeListener: (() => void) | null;
  private readonly onVoiceEndedListeners = new Set<(voiceId: number, seq: number) => void>();
  private readonly voiceEndedScratch = new Uint16Array(32);
  private readonly voiceEndedRangeScratch: VoiceEndedRangeResult = {
    seq: 0,
    ids: new Uint16Array(0),
  };
  private readonly preReservedBlocks: Array<{ offset: number; size: number }> = [];
  private uploaderInstance: PcmBankUploader | null;
  private uploaderPromise: Promise<PcmBankUploader> | null = null;
  private lazyUploaderFacade: PcmBankUploader | null = null;
  private uploaderFaultError: Error | null = null;
  private lastObservedVoiceEndedSeq = 0;
  private closed = false;

  private constructor(
    context: AudioContext,
    ownsContext: boolean,
    workletNode: AudioWorkletNode,
    transport: AudioCommandTransport,
    uploader: PcmBankUploader | null,
    userSlabOffset: number,
    slabCapacityBytes: number,
    assetPort1: MessagePort | null,
    initialVoiceEndedCb?: (voiceId: number, seq: number) => void,
  ) {
    this.context = context;
    this.ownsContext = ownsContext;
    this.workletNode = workletNode;
    this.transport = transport;
    this.uploaderInstance = uploader;
    this.userSlabOffset = align64(Math.max(0, userSlabOffset));
    this.slabCapacityBytes = slabCapacityBytes;
    this.assetPort1 = assetPort1;
    this.sabTelemetryView = transport.sharedRingBuffer
      ? new Uint32Array(transport.sharedRingBuffer)
      : null;
    if (initialVoiceEndedCb) {
      this.onVoiceEndedListeners.add(initialVoiceEndedCb);
    }

    this.syncSuspendedState();
    if (typeof context.addEventListener === 'function') {
      this.stateChangeListener = () => this.syncSuspendedState();
      context.addEventListener('statechange', this.stateChangeListener);
    } else {
      this.stateChangeListener = null;
    }
  }

  public get hasUploader(): boolean {
    return this.uploaderInstance !== null;
  }

  /**
   * Returns the `PcmBankUploader` synchronously when already initialized (`preloadUploader: true`
   * or after `ensureUploader()`), or lazily loads and instantiates it asynchronously.
   */
  public getUploader(): PcmBankUploader | Promise<PcmBankUploader> {
    if (this.uploaderInstance !== null) {
      return this.uploaderInstance;
    }
    return this.ensureUploader();
  }

  /**
   * Lazily imports `./pcm-uploader` and instantiates `PcmBankUploader` once, reusing the
   * in-flight promise across concurrent callers and adopting any pre-reserved ping-pong slab ranges.
   */
  public ensureUploader(): Promise<PcmBankUploader> {
    if (this.uploaderInstance !== null) {
      return Promise.resolve(this.uploaderInstance);
    }
    if (this.uploaderFaultError !== null) {
      return Promise.reject(this.uploaderFaultError);
    }
    if (this.closed) {
      return Promise.reject(new Error('PcmBankUploader has been disposed'));
    }
    if (this.uploaderPromise !== null) {
      return this.uploaderPromise;
    }
    if (!this.assetPort1) {
      return Promise.reject(new Error('AudioEngineHost asset MessagePort is unavailable'));
    }
    const port1 = this.assetPort1;
    this.uploaderPromise = import('./pcm-uploader')
      .then(({ PcmBankUploader }) => {
        const uploader = new PcmBankUploader(
          port1 as unknown as TransferableMessagePortLike,
          this.userSlabOffset,
          this.slabCapacityBytes,
        );
        if (this.preReservedBlocks.length > 0) {
          for (const blk of this.preReservedBlocks) {
            uploader.reserveSlabBlock(blk.offset, blk.size);
          }
          this.preReservedBlocks.length = 0;
        }
        if (this.closed) {
          uploader.dispose(new Error('PcmBankUploader disposed before upload completed'));
          throw new Error('PcmBankUploader has been disposed');
        }
        if (this.uploaderFaultError !== null) {
          uploader.abortPending(this.uploaderFaultError, true);
        }
        this.uploaderInstance = uploader;
        return uploader;
      })
      .catch((err) => {
        this.uploaderPromise = null;
        throw err;
      });
    return this.uploaderPromise;
  }

  /**
   * Backwards-compatible `uploader` accessor: returns the concrete `PcmBankUploader` once
   * initialized, or a lightweight lazy facade that loads `PcmBankUploader` on first upload
   * while supporting synchronous slab reservations / stats queries with zero eager bundle cost.
   */
  public get uploader(): PcmBankUploader {
    if (this.uploaderInstance !== null) {
      return this.uploaderInstance;
    }
    if (this.lazyUploaderFacade !== null) {
      return this.lazyUploaderFacade;
    }
    const host = this;
    const computePreFreeBlocks = (): Array<{ offset: number; size: number }> => {
      const cap = host.slabCapacityBytes & ~63;
      const base = align64(Math.max(0, host.userSlabOffset));
      const free: Array<{ offset: number; size: number }> = [];
      let cursor = base;
      for (const blk of host.preReservedBlocks) {
        if (blk.offset > cursor) {
          free.push({ offset: cursor, size: blk.offset - cursor });
        }
        cursor = Math.max(cursor, blk.offset + blk.size);
      }
      if (cap > cursor) {
        free.push({ offset: cursor, size: cap - cursor });
      }
      return free;
    };

    const facade = {
      get allocatedBytes(): number {
        if (host.uploaderInstance !== null) return host.uploaderInstance.allocatedBytes;
        let used = 0;
        for (const blk of host.preReservedBlocks) used += blk.size;
        return host.userSlabOffset + used;
      },
      get minUserSlabOffset(): number {
        return host.uploaderInstance !== null
          ? host.uploaderInstance.minUserSlabOffset
          : host.userSlabOffset;
      },
      get pooledBufferCount(): number {
        return host.uploaderInstance !== null ? host.uploaderInstance.pooledBufferCount : 4;
      },
      getSlabStats(): SlabAllocatorStats {
        if (host.uploaderInstance !== null) {
          return host.uploaderInstance.getSlabStats();
        }
        const totalManagedBytes = Math.max(0, (host.slabCapacityBytes & ~63) - host.userSlabOffset);
        let usedBytes = 0;
        for (const blk of host.preReservedBlocks) usedBytes += blk.size;
        const freeBlocks = computePreFreeBlocks();
        let freeBytes = 0;
        let largestFreeBlockBytes = 0;
        for (const blk of freeBlocks) {
          freeBytes += blk.size;
          if (blk.size > largestFreeBlockBytes) largestFreeBlockBytes = blk.size;
        }
        const fragmentationRatio = freeBytes > 0 ? 1 - largestFreeBlockBytes / freeBytes : 0;
        return {
          baseOffsetBytes: host.userSlabOffset,
          capacityBytes: host.slabCapacityBytes,
          totalManagedBytes,
          usedBytes,
          freeBytes,
          largestFreeBlockBytes,
          freeBlockCount: freeBlocks.length,
          fragmentationRatio,
        };
      },
      setUserSlabBaseOffset(offsetBytes: number): void {
        if (host.uploaderInstance !== null) {
          host.uploaderInstance.setUserSlabBaseOffset(offsetBytes);
          return;
        }
        host.userSlabOffset = align64(Math.max(0, offsetBytes));
      },
      setSlabCapacityBytes(capacityBytes: number): void {
        if (host.uploaderInstance !== null) {
          host.uploaderInstance.setSlabCapacityBytes(capacityBytes);
          return;
        }
        if (Number.isFinite(capacityBytes) && capacityBytes > 0) {
          host.slabCapacityBytes = capacityBytes >>> 0;
        }
      },
      reserveSlabBlock(offset: number, byteLength: number): void {
        if (host.uploaderInstance !== null) {
          host.uploaderInstance.reserveSlabBlock(offset, byteLength);
          return;
        }
        const aligned = align64(byteLength);
        host.preReservedBlocks.push({ offset, size: aligned });
        host.preReservedBlocks.sort((a, b) => a.offset - b.offset);
      },
      freeSlab(offset: number, byteLength: number): void {
        if (host.uploaderInstance !== null) {
          host.uploaderInstance.freeSlab(offset, byteLength);
          return;
        }
        if (
          !Number.isSafeInteger(offset) ||
          offset < host.userSlabOffset ||
          (offset & 63) !== 0
        ) {
          throw new RangeError(
            `freeSlab offset (${offset}) must be 64-byte aligned and >= userSlabBaseOffset (${host.userSlabOffset})`,
          );
        }
        if (!Number.isSafeInteger(byteLength) || byteLength <= 0) {
          throw new RangeError(`freeSlab byteLength (${byteLength}) must be a positive integer`);
        }
        const aligned = align64(byteLength);
        const end = offset + aligned;
        for (let i = 0; i < host.preReservedBlocks.length; i++) {
          const blk = host.preReservedBlocks[i]!;
          const blkEnd = blk.offset + blk.size;
          if (blk.offset <= offset && end <= blkEnd) {
            if (blk.offset === offset && blkEnd === end) {
              host.preReservedBlocks.splice(i, 1);
            } else if (blk.offset === offset) {
              blk.offset = end;
              blk.size = blkEnd - end;
            } else if (blkEnd === end) {
              blk.size = offset - blk.offset;
            } else {
              blk.size = offset - blk.offset;
              host.preReservedBlocks.splice(i + 1, 0, { offset: end, size: blkEnd - end });
            }
            return;
          }
        }
        throw new RangeError(
          `Double-free or invalid freeSlab range [${offset}..${end})`,
        );
      },
      allocatePingPongPair(slotByteLength: number): [number, number] {
        if (host.uploaderInstance !== null) {
          return host.uploaderInstance.allocatePingPongPair(slotByteLength);
        }
        if (!Number.isSafeInteger(slotByteLength) || slotByteLength <= 0) {
          throw new RangeError(`slotByteLength (${slotByteLength}) must be a positive integer`);
        }
        const stride = align64(slotByteLength);
        const needed = stride * 2;
        const freeBlocks = computePreFreeBlocks();
        let bestOffset = -1;
        let bestSize = Infinity;
        for (const blk of freeBlocks) {
          if (blk.size >= needed && blk.size < bestSize) {
            bestSize = blk.size;
            bestOffset = blk.offset;
            if (blk.size === needed) break;
          }
        }
        if (bestOffset < 0) {
          throw new RangeError(
            `Sample slab capacity exceeded: need ${needed} B (64B-aligned) before uploader initialization`,
          );
        }
        host.preReservedBlocks.push({ offset: bestOffset, size: needed });
        host.preReservedBlocks.sort((a, b) => a.offset - b.offset);
        return [bestOffset, bestOffset + stride];
      },
      abortPending(reason: Error, permanent = false): void {
        if (permanent && host.uploaderFaultError === null) {
          host.uploaderFaultError = reason;
        }
        host.uploaderInstance?.abortPending(reason, permanent);
      },
      dispose(reason?: Error): void {
        if (host.uploaderInstance !== null) {
          host.uploaderInstance.dispose(reason);
        }
      },
      uploadPcmAsset(
        params: Parameters<PcmBankUploader['uploadPcmAsset']>[0],
      ): Promise<UploadedAudioBankHandle> {
        if (host.uploaderInstance !== null) {
          return host.uploaderInstance.uploadPcmAsset(params);
        }
        return host.ensureUploader().then((u) => u.uploadPcmAsset(params));
      },
      uploadImaAdpcmAsset(
        params: Parameters<PcmBankUploader['uploadImaAdpcmAsset']>[0],
      ): Promise<UploadedAudioBankHandle> {
        if (host.uploaderInstance !== null) {
          return host.uploaderInstance.uploadImaAdpcmAsset(params);
        }
        return host.ensureUploader().then((u) => u.uploadImaAdpcmAsset(params));
      },
    };
    this.lazyUploaderFacade = facade as unknown as PcmBankUploader;
    return this.lazyUploaderFacade;
  }

  private notifyWorkletFailure(err: Error, permanent: boolean): void {
    if (permanent && this.uploaderFaultError === null) {
      this.uploaderFaultError = err;
    }
    this.uploaderInstance?.abortPending(err, permanent);
  }

  private syncSuspendedState(): void {
    if (this.closed) return;
    const isSuspended = (this.context.state as string) !== 'running';
    if (this.sabTelemetryView) {
      setSabHostSuspendedFlag(this.sabTelemetryView, isSuspended);
    }
    this.transport?.setSuspended?.(isSuspended);
    try {
      const msg: WorkletSuspendedMessage = { type: 'SUSPENDED', suspended: isSuspended };
      this.workletNode?.port?.postMessage(msg);
    } catch {
      // Port already closed
    }
  }

  public static async create(options: AudioEngineHostOptions = {}): Promise<AudioEngineHost> {
    const profile: AudioDspProfile = options.profile ?? 'full';
    const ownsContext = !options.context;
    const context =
      options.context ??
      (() => {
        const ctxOpts: AudioContextOptions = {
          latencyHint: options.latencyHint ?? 'interactive',
        };
        if (options.sampleRate !== undefined) {
          ctxOpts.sampleRate = options.sampleRate;
        }
        return new AudioContext(ctxOpts);
      })();

    let assetChannel: MessageChannel | null = null;
    let uploader: PcmBankUploader | null = null;
    let createdHost: AudioEngineHost | null = null;
    let workletNode: AudioWorkletNode | null = null;
    let transport: AudioCommandTransport | null = null;
    let compiled: CompiledAudioDspSource | null = null;

    try {
      const moduleUrl = options.workletModuleUrl
        ? options.workletModuleUrl.toString()
        : (AudioEngineHost.defaultWorkletUrl ?? '');
      if (!moduleUrl) {
        throw new Error('Missing AudioWorklet module URL (defaultWorkletUrl unconfigured)');
      }
      await context.audioWorklet.addModule(moduleUrl);

      const wasmSource =
        options.wasmUrlOrSource ??
        (AudioEngineHost.defaultResolveWasmUrl
          ? AudioEngineHost.defaultResolveWasmUrl(profile)
          : '');
      if (!wasmSource) {
        throw new Error('Missing Audio DSP Wasm source URL (defaultResolveWasmUrl unconfigured)');
      }
      compiled = await compileAudioDspModuleWithBytes(wasmSource);
      workletNode = new AudioWorkletNode(context, ENGINE_AUDIO_WORKLET_PROCESSOR_NAME, {
        numberOfInputs: 0,
        numberOfOutputs: 1,
        outputChannelCount: [2],
      });
      workletNode.connect(options.destination ?? context.destination);

      const canUseSab =
        !options.forceTransferableFallback &&
        Boolean(
          (globalThis as { crossOriginIsolated?: boolean }).crossOriginIsolated &&
            typeof SharedArrayBuffer !== 'undefined',
        );

      let resolveReady!: (msg: WorkletDspReadyMessage) => void;
      let rejectReady!: (err: Error) => void;
      let readySettled = false;
      const readyPromise = new Promise<WorkletDspReadyMessage>((resolve, reject) => {
        resolveReady = resolve;
        rejectReady = reject;
      });
      readyPromise.catch(() => {});

      const handleWorkletFailure = (err: Error, permanent: boolean): void => {
        uploader?.abortPending(err, permanent);
        createdHost?.notifyWorkletFailure(err, permanent);
        if (!readySettled) {
          readySettled = true;
          rejectReady(err);
        } else {
          options.onProcessorError?.(err);
        }
      };

      workletNode.onprocessorerror = (ev: Event) => {
        const detail =
          ev &&
          typeof ev === 'object' &&
          'message' in ev &&
          typeof (ev as { message?: unknown }).message === 'string'
            ? (ev as { message: string }).message
            : 'AudioWorkletProcessor crashed (processorerror)';
        handleWorkletFailure(new Error(`AudioWorklet processor error: ${detail}`), true);
      };

      workletNode.port.onmessageerror = () => {
        handleWorkletFailure(
          new Error('AudioWorklet MessagePort deserialization error (onmessageerror)'),
          true,
        );
      };

      const onControlPayload = (payload: unknown): void => {
        if (typeof payload === 'object' && payload !== null && 'type' in payload) {
          const typed = payload as WorkletDspReadyMessage | WorkletDspErrorMessage;
          if (typed.type === 'DSP_READY') {
            if (!readySettled) {
              readySettled = true;
              resolveReady(typed);
            }
          } else if (typed.type === 'DSP_ERROR') {
            const prefix = readySettled
              ? 'AudioWorklet DSP runtime error'
              : 'AudioWorklet DSP initialization failed';
            handleWorkletFailure(new Error(`${prefix}: ${typed.message}`), false);
          }
        }
      };

      transport = createOptimalAudioTransport({
        crossOriginIsolated: canUseSab,
        sampleRateHz: context.sampleRate,
        fallbackPort: workletNode.port as unknown as TransferableMessagePortLike,
        onNonBatchMessage: onControlPayload,
      });
      if (canUseSab) {
        workletNode.port.onmessage = (ev: MessageEvent<unknown>) => onControlPayload(ev.data);
      }

      assetChannel = new MessageChannel();

      const initialSuspended = (context.state as string) !== 'running';
      if (transport.sharedRingBuffer !== null) {
        setSabHostSuspendedFlag(new Uint32Array(transport.sharedRingBuffer), initialSuspended);
      }

      const initMsg: WorkletInitMessage = {
        type: 'INIT_DSP',
        dspModule: compiled.module,
        ringSab: transport.sharedRingBuffer,
        sampleRate: context.sampleRate,
        profile,
        assetPort: assetChannel.port2 as unknown as TransferableMessagePortLike,
        suspended: initialSuspended,
      };

      try {
        try {
          workletNode.port.postMessage(initMsg, [assetChannel.port2]);
        } catch (postErr) {
          // Safari / embedded WebView `DataCloneError` guard on `WebAssembly.Module`:
          // reuses the single-fetch bytes without issuing a second network request.
          const isDataCloneError =
            typeof DOMException !== 'undefined' &&
            postErr instanceof DOMException &&
            postErr.name === 'DataCloneError';
          if (!isDataCloneError) {
            throw postErr;
          }
          const rawBytes = await compiled.getTransferableBytes();
          workletNode.port.postMessage(
            {
              type: 'INIT_DSP',
              wasmBytes: rawBytes,
              ringSab: transport.sharedRingBuffer,
              sampleRate: context.sampleRate,
              profile,
              assetPort: assetChannel.port2,
              suspended: initialSuspended,
            },
            [rawBytes, assetChannel.port2],
          );
        }
      } finally {
        compiled.release();
        compiled = null;
      }

      const timeoutMs = options.readyTimeoutMs ?? 5_000;
      let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
      let readyMsg: WorkletDspReadyMessage;
      try {
        readyMsg = await Promise.race([
          readyPromise,
          new Promise<WorkletDspReadyMessage>((_resolve, reject) => {
            timeoutHandle = setTimeout(() => {
              readySettled = true;
              reject(
                new Error(
                  `Timed out after ${timeoutMs}ms waiting for AudioWorklet DSP_READY handshake`,
                ),
              );
            }, timeoutMs);
          }),
        ]);
      } finally {
        if (timeoutHandle !== undefined) {
          clearTimeout(timeoutHandle);
        }
      }

      if (options.preloadUploader === true) {
        const { PcmBankUploader } = await import('./pcm-uploader');
        uploader = new PcmBankUploader(
          assetChannel.port1 as unknown as TransferableMessagePortLike,
          readyMsg.userSlabOffset,
          readyMsg.slabCapacityBytes,
        );
      }

      createdHost = new AudioEngineHost(
        context,
        ownsContext,
        workletNode,
        transport,
        uploader,
        readyMsg.userSlabOffset,
        readyMsg.slabCapacityBytes,
        assetChannel.port1,
        options.onVoiceEnded,
      );
      return createdHost;
    } catch (err) {
      compiled?.release();
      uploader?.dispose();
      transport?.dispose?.();
      if (workletNode) {
        try {
          const shutdownMsg: WorkletShutdownMessage = { type: 'SHUTDOWN' };
          workletNode.port.postMessage(shutdownMsg);
        } catch {
          // ignore
        }
        workletNode.onprocessorerror = null;
        workletNode.port.onmessage = null;
        workletNode.port.onmessageerror = null;
        workletNode.port.close?.();
        workletNode.disconnect();
      }
      assetChannel?.port1.close();
      assetChannel?.port2.close();
      if (ownsContext) {
        await context.close().catch(() => {});
      }
      throw err;
    }
  }

  /**
   * Relinquishes Main Thread SAB producer writes after handing `transport.sharedRingBuffer`
   * to a dedicated Engine Worker, enforcing strict SPSC single-producer ownership while
   * keeping Main Thread `readTelemetry()` and atomic `AUDIO_HOST_FLAG_SUSPENDED` sync operational.
   */
  public detachSabProducer(): void {
    if (this.transport instanceof SabSpscAudioTransport) {
      this.transport.detachProducer();
    }
  }

  /**
   * Resumes the underlying `AudioContext` from `'suspended'` AND iOS Safari `'interrupted'` states.
   */
  public async resume(): Promise<void> {
    const state = this.context.state as string;
    if (state !== 'running' && state !== 'closed') {
      await this.context.resume();
    }
    this.syncSuspendedState();
  }

  public async suspend(): Promise<void> {
    if (this.context.state === 'running') {
      await this.context.suspend();
    }
    this.syncSuspendedState();
  }

  /**
   * Lock-free read-only telemetry snapshot (in Mode A reads SAB atomically without touching producer `head`).
   */
  public onVoiceEnded(cb: (voiceId: number, seq: number) => void): () => void {
    this.onVoiceEndedListeners.add(cb);
    return () => {
      this.onVoiceEndedListeners.delete(cb);
    };
  }

  /**
   * Lock-free 32-entry voice-ended ring reader since `lastSeq`.
   */
  public readVoiceEndedRange(
    lastSeq: number,
    scratchIds?: Uint16Array,
    out?: VoiceEndedRangeResult,
  ): VoiceEndedRangeResult {
    if (this.sabTelemetryView !== null) {
      return readSabVoiceEndedRange(this.sabTelemetryView, lastSeq, scratchIds, out);
    }
    if (typeof this.transport.readVoiceEndedRange === 'function') {
      return this.transport.readVoiceEndedRange(lastSeq, scratchIds, out);
    }
    return { seq: this.lastObservedVoiceEndedSeq, ids: new Uint16Array(0) };
  }

  /**
   * Lock-free read-only telemetry snapshot (in Mode A reads SAB atomically without touching producer `head`).
   * Also triggers registered `onVoiceEnded` callbacks when `voiceEndedSeq` has advanced.
   */
  public readTelemetry(
    out: AudioTelemetrySnapshot = createEmptyAudioTelemetry(),
  ): AudioTelemetrySnapshot {
    const snap =
      this.sabTelemetryView !== null
        ? readSabAudioTelemetry(this.sabTelemetryView, out)
        : this.transport.readTelemetry(out);
    if (snap.voiceEndedSeq !== this.lastObservedVoiceEndedSeq) {
      if (this.onVoiceEndedListeners.size > 0) {
        const range = this.readVoiceEndedRange(
          this.lastObservedVoiceEndedSeq,
          this.voiceEndedScratch,
          this.voiceEndedRangeScratch,
        );
        const startSeq = (range.seq - range.ids.length) >>> 0;
        for (let i = 0; i < range.ids.length; i++) {
          const voiceId = range.ids[i]!;
          const seq = (startSeq + i + 1) >>> 0;
          for (const listener of this.onVoiceEndedListeners) {
            listener(voiceId, seq);
          }
        }
        this.lastObservedVoiceEndedSeq = range.seq;
      } else {
        this.lastObservedVoiceEndedSeq = snap.voiceEndedSeq;
      }
    }
    return snap;
  }

  public dispose(): Promise<void> {
    return this.close();
  }

  public async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.onVoiceEndedListeners.clear();
    if (this.stateChangeListener && typeof this.context.removeEventListener === 'function') {
      this.context.removeEventListener('statechange', this.stateChangeListener);
    }
    if (this.uploaderInstance !== null) {
      this.uploaderInstance.dispose();
    } else if (this.uploaderFaultError === null) {
      this.uploaderFaultError = new Error('PcmBankUploader has been disposed');
    }
    this.transport.dispose?.();
    try {
      const shutdownMsg: WorkletShutdownMessage = { type: 'SHUTDOWN' };
      this.workletNode.port.postMessage(shutdownMsg);
    } catch {
      // Port already closed
    }
    this.workletNode.onprocessorerror = null;
    this.workletNode.port.onmessage = null;
    this.workletNode.port.onmessageerror = null;
    this.workletNode.disconnect();
    // Close owned AudioContext before closing workletNode.port so the queued SHUTDOWN message is
    // never dropped by synchronous port disentanglement on WebKit / Node runtimes.
    // Foreign caller-supplied AudioContexts are never closed here.
    if (this.ownsContext && this.context.state !== 'closed') {
      await this.context.close();
    }
    this.workletNode.port.close?.();
    this.assetPort1?.close();
  }
}

export {
  AUDIO_BUS_COUNT,
  AUDIO_BUS_MASTER,
  AUDIO_CAP_ABI_LAYOUT_HASH,
  AUDIO_CAP_FDN_REVERB8,
  AUDIO_CAP_FDN_SILENCE_FASTPATH,
  AUDIO_CAP_GAIN_Q2_14,
  AUDIO_CAP_PITCH_Q4_12,
  AUDIO_CAP_SIMD128,
  AUDIO_CAP_TELEMETRY_V4,
  AUDIO_CAP_VOICE_EXT,
  AUDIO_GAIN_Q2_14_ONE,
  AUDIO_OP_SET_VOICE_EXT,
  AUDIO_PARAM_BUS_LPF_AMBIENCE,
  AUDIO_PARAM_BUS_LPF_COMBAT,
  AUDIO_PARAM_BUS_LPF_CRITICAL,
  AUDIO_PARAM_BUS_LPF_DIALOGUE,
  AUDIO_PARAM_BUS_LPF_HZ_BASE,
  AUDIO_PARAM_BUS_LPF_MUSIC,
  AUDIO_PITCH_Q4_12_ONE,
  AUDIO_QUANTUM_FRAMES_CONST,
  AUDIO_SPSC_CAPACITY,
  AUDIO_SPSC_HEADER_BYTES,
  AUDIO_SPSC_TOTAL_BYTES,
  AUDIO_TRANSFER_ABI_MAJOR_MASK,
  AUDIO_TRANSFER_ABI_MAJOR_SHIFT,
  AUDIO_TRANSFER_BATCH_BYTE_OFFSETS,
  AUDIO_TRANSFER_BATCH_CAPACITY,
  AUDIO_TRANSFER_BATCH_HEADER_BYTES,
  AUDIO_TRANSFER_BATCH_TOTAL_BYTES,
  AUDIO_TRANSFER_FLAG_REVERB_ACTIVE,
  AUDIO_TRANSFER_FLAG_TELEMETRY_PROBE,
  AUDIO_VOICE_ENDED_RING_CAPACITY,
  AUDIO_VOICE_ENDED_RING_MASK,
  AUDIO_VOICE_EXT_FLAG_CONE,
  AUDIO_VOICE_EXT_FLAG_DOPPLER,
  AUDIO_VOICE_EXT_FLAG_LISTENER_VEL,
  AUDIO_VOICE_EXT_FLAG_REVERB_PRESET,
  AUDIO_VOICE_EXT_FLAG_START_OFFSET,
  AUDIO_WASM_INBOX_CAPACITY,
  AUDIO_WASM_MEMORY_BYTES,
  AUDIO_WASM_MEMORY_PAGES,
  AudioBusId,
  AudioOpcode,
  AudioPacketScratchEncoder,
  AudioParamId,
  AudioReverbPreset,
  AudioSampleFormat,
  BuiltinProceduralAssetId,
  DEFAULT_SLAB_CAPACITY_BYTES,
  DEFAULT_UPLOAD_TIMEOUT_MS,
  DEFAULT_USER_SLAB_START_OFFSET,
  DSP_ABI_LAYOUT_HASH,
  DSP_ABI_LAYOUT_HASH_HI,
  DSP_ABI_LAYOUT_HASH_LO,
  DSP_ABI_VERSION,
  DSP_ABI_VERSION_MAJOR,
  DSP_ABI_VERSION_MINOR,
  ENGINE_AUDIO_WORKLET_PROCESSOR_NAME,
  IMA_ADPCM_BLOCK_BYTES_CONST,
  IMA_ADPCM_BLOCK_FRAMES_CONST,
  LITE_WASM_MIN_MEMORY_BYTES,
  MAX_ASSET_SAMPLE_RATE_HZ,
  MAX_USER_ASSET_ID,
  MIN_ASSET_SAMPLE_RATE_HZ,
  MIN_USER_ASSET_ID,
  PCM_CHUNK_ACK_OFFSET_WORDS,
  PCM_CHUNK_ACK_OK,
  PCM_CHUNK_ACK_REJECTED,
  PCM_CHUNK_HEADER_BYTES,
  PCM_CHUNK_MAX_PAYLOAD_BYTES,
  PCM_CHUNK_TOKEN_OFFSET_WORDS,
  PCM_CHUNK_TOTAL_BYTES,
  PCM_CHUNK_TRANSFER_MAGIC,
  SabSpscAudioTransport,
  TransferablePoolAudioTransport,
  compileAudioDspModule,
  compileAudioDspModuleWithBytes,
  createEmptyAudioTelemetry,
  createOptimalAudioTransport,
  f32ToU32Bits,
  fetchAudioDspWasmBytes,
  instantiateAudioDspSync,
  isSabHostSuspended,
  packAudioGainQ2_14,
  packAudioPitchQ4_12,
  readSabAudioTelemetry,
  readSabVoiceEndedRange,
  setSabHostSuspendedFlag,
  u32BitsToF32,
  unpackAudioGainQ2_14,
  unpackAudioPitchQ4_12,
  validateAudioSpscRingSab,
  type AudioCommandTransport,
  type AudioDspProfile,
  type AudioDspWasmExports,
  type AudioDspWasmSource,
  type AudioTelemetrySnapshot,
  type CommitAssetParams,
  type CompiledAudioDspSource,
  type PlayVoiceParams,
  type SetParamParams,
  type SetVoiceExtParams,
  type SlabAllocatorStats,
  type SlabFreeBlock,
  type TransferableMessagePortLike,
  type UpdateVoiceSpatialParams,
  type UploadedAudioBankHandle,
  type VoiceEndedRangeResult,
  type WorkletControlMessage,
  type WorkletDspErrorMessage,
  type WorkletDspReadyMessage,
  type WorkletInitMessage,
  type WorkletShutdownMessage,
  type WorkletSuspendedMessage,
};
