import {
  AUDIO_BUS_COUNT,
  AUDIO_BUS_MASTER,
  AUDIO_PARAM_BUS_LPF_AMBIENCE,
  AUDIO_PARAM_BUS_LPF_COMBAT,
  AUDIO_PARAM_BUS_LPF_CRITICAL,
  AUDIO_PARAM_BUS_LPF_DIALOGUE,
  AUDIO_PARAM_BUS_LPF_HZ_BASE,
  AUDIO_PARAM_BUS_LPF_MUSIC,
  AUDIO_SPSC_CAPACITY,
  AUDIO_SPSC_HEADER_BYTES,
  AUDIO_SPSC_TOTAL_BYTES,
  AUDIO_TRANSFER_BATCH_BYTE_OFFSETS,
  AUDIO_TRANSFER_BATCH_CAPACITY,
  AUDIO_TRANSFER_BATCH_HEADER_BYTES,
  AUDIO_TRANSFER_BATCH_TOTAL_BYTES,
  AUDIO_VOICE_ENDED_RING_CAPACITY,
  AUDIO_VOICE_ENDED_RING_MASK,
  AUDIO_WASM_INBOX_CAPACITY,
  AUDIO_WASM_MEMORY_BYTES,
  AUDIO_WASM_MEMORY_PAGES,
  AudioOpcode,
  DSP_ABI_VERSION,
} from './abi.generated';
import {
  type BrowserAudioGate04Options,
  type BrowserAudioGate04Result,
  runBrowserAudioWorkletGate04,
} from './gate-0-4-browser';
import {
  AudioBusId,
  AudioPacketScratchEncoder,
  AudioParamId,
  AudioSampleFormat,
  BuiltinProceduralAssetId,
  type CommitAssetParams,
  type PlayVoiceParams,
  type SetParamParams,
  type UpdateVoiceSpatialParams,
} from './packets';
import {
  DEFAULT_SLAB_CAPACITY_BYTES,
  DEFAULT_UPLOAD_TIMEOUT_MS,
  DEFAULT_USER_SLAB_START_OFFSET,
  IMA_ADPCM_BLOCK_BYTES_CONST,
  IMA_ADPCM_BLOCK_FRAMES_CONST,
  MAX_ASSET_SAMPLE_RATE_HZ,
  MAX_USER_ASSET_ID,
  MIN_ASSET_SAMPLE_RATE_HZ,
  MIN_USER_ASSET_ID,
  PcmBankUploader,
  type SlabAllocatorStats,
  type SlabFreeBlock,
  type UploadedAudioBankHandle,
  supportsWebCodecsOpusDecoder,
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
import { type AudioDspProfile, resolveDefaultAudioWasmUrl } from './wasm-url';
import { AUDIO_QUANTUM_FRAMES_CONST } from './worklet-constants';
import {
  ENGINE_AUDIO_WORKLET_PROCESSOR_NAME,
  EngineAudioWorkletKernel,
  PCM_CHUNK_ACK_OFFSET_WORDS,
  PCM_CHUNK_ACK_OK,
  PCM_CHUNK_ACK_REJECTED,
  PCM_CHUNK_HEADER_BYTES,
  PCM_CHUNK_MAX_PAYLOAD_BYTES,
  PCM_CHUNK_TOKEN_OFFSET_WORDS,
  PCM_CHUNK_TOTAL_BYTES,
  PCM_CHUNK_TRANSFER_MAGIC,
  type WorkletControlMessage,
  type WorkletDspErrorMessage,
  type WorkletDspReadyMessage,
  type WorkletInitMessage,
  type WorkletShutdownMessage,
  type WorkletSuspendedMessage,
} from './worklet-processor';
import { AUDIO_WORKLET_MODULE_URL } from './worklet-url';

export { AUDIO_WORKLET_MODULE_URL };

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
  /** Optional callback invoked if the AudioWorklet thread crashes (`processorerror`) or reports a post-init `DSP_ERROR`. */
  onProcessorError?: (err: Error) => void;
  /** Optional callback invoked when `voiceEndedSeq` advances on telemetry polls. */
  onVoiceEnded?: (voiceId: number, seq: number) => void;
}

/**
 * Browser `AudioContext` + `AudioWorkletNode` Lifecycle Coordinator (`AudioEngineHost`).
 *
 * - Compiles `gerry_audio_dsp.wasm` off the audio thread via single-fetch `WebAssembly.compileStreaming`.
 * - Loads the CSP-safe Vite 8 bundled `worklet-entry.ts?worker&url` ES module (zero `blob:` URLs).
 * - Automatically selects Mode A (`65,792 B` `SharedArrayBuffer` SPSC ring) when `crossOriginIsolated`
 *   is active, or gracefully falls back to Mode B (`4 × 4,160 B` Zero-GC Transferable `ArrayBuffer` pool).
 * - Fail-fast `DSP_READY` / `DSP_ERROR` / `processorerror` / timeout handshake (never returns a silently dead host!).
 * - Propagates autoplay-suspended state via atomic SAB `hostFlags` (even after `detachSabProducer()`)
 *   and cleanly terminates `process()` via `SHUTDOWN`.
 */
export class AudioEngineHost {
  public readonly context: AudioContext;
  public readonly workletNode: AudioWorkletNode;
  public readonly transport: AudioCommandTransport;
  public readonly uploader: PcmBankUploader;
  public readonly encoder = new AudioPacketScratchEncoder();
  public readonly userSlabOffset: number;
  public readonly slabCapacityBytes: number;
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
  private lastObservedVoiceEndedSeq = 0;
  private closed = false;

  private constructor(
    context: AudioContext,
    ownsContext: boolean,
    workletNode: AudioWorkletNode,
    transport: AudioCommandTransport,
    uploader: PcmBankUploader,
    userSlabOffset: number,
    slabCapacityBytes: number,
    assetPort1: MessagePort | null,
    initialVoiceEndedCb?: (voiceId: number, seq: number) => void,
  ) {
    this.context = context;
    this.ownsContext = ownsContext;
    this.workletNode = workletNode;
    this.transport = transport;
    this.uploader = uploader;
    this.userSlabOffset = userSlabOffset;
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
    let workletNode: AudioWorkletNode | null = null;
    let transport: AudioCommandTransport | null = null;
    let compiled: CompiledAudioDspSource | null = null;

    try {
      const moduleUrl = options.workletModuleUrl
        ? options.workletModuleUrl.toString()
        : AUDIO_WORKLET_MODULE_URL;
      await context.audioWorklet.addModule(moduleUrl);

      const wasmSource = options.wasmUrlOrSource ?? resolveDefaultAudioWasmUrl(profile);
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
        fallbackPort: workletNode.port as unknown as TransferableMessagePortLike,
        onNonBatchMessage: onControlPayload,
      });
      if (canUseSab) {
        workletNode.port.onmessage = (ev: MessageEvent<unknown>) => onControlPayload(ev.data);
      }

      assetChannel = new MessageChannel();
      uploader = new PcmBankUploader(
        assetChannel.port1 as unknown as TransferableMessagePortLike,
      );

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

      uploader.setUserSlabBaseOffset(readyMsg.userSlabOffset);
      uploader.setSlabCapacityBytes(readyMsg.slabCapacityBytes);

      return new AudioEngineHost(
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
    this.uploader.dispose();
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
  AUDIO_PARAM_BUS_LPF_AMBIENCE,
  AUDIO_PARAM_BUS_LPF_COMBAT,
  AUDIO_PARAM_BUS_LPF_CRITICAL,
  AUDIO_PARAM_BUS_LPF_DIALOGUE,
  AUDIO_PARAM_BUS_LPF_HZ_BASE,
  AUDIO_PARAM_BUS_LPF_MUSIC,
  AUDIO_QUANTUM_FRAMES_CONST,
  AUDIO_SPSC_CAPACITY,
  AUDIO_SPSC_HEADER_BYTES,
  AUDIO_SPSC_TOTAL_BYTES,
  AUDIO_TRANSFER_BATCH_BYTE_OFFSETS,
  AUDIO_TRANSFER_BATCH_CAPACITY,
  AUDIO_TRANSFER_BATCH_HEADER_BYTES,
  AUDIO_TRANSFER_BATCH_TOTAL_BYTES,
  AUDIO_VOICE_ENDED_RING_CAPACITY,
  AUDIO_VOICE_ENDED_RING_MASK,
  AUDIO_WASM_INBOX_CAPACITY,
  AUDIO_WASM_MEMORY_BYTES,
  AUDIO_WASM_MEMORY_PAGES,
  AudioBusId,
  AudioOpcode,
  AudioPacketScratchEncoder,
  AudioParamId,
  AudioSampleFormat,
  BuiltinProceduralAssetId,
  DEFAULT_SLAB_CAPACITY_BYTES,
  DEFAULT_UPLOAD_TIMEOUT_MS,
  DEFAULT_USER_SLAB_START_OFFSET,
  DSP_ABI_VERSION,
  ENGINE_AUDIO_WORKLET_PROCESSOR_NAME,
  EngineAudioWorkletKernel,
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
  PcmBankUploader,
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
  readSabAudioTelemetry,
  readSabVoiceEndedRange,
  resolveDefaultAudioWasmUrl,
  runBrowserAudioWorkletGate04,
  setSabHostSuspendedFlag,
  supportsWebCodecsOpusDecoder,
  u32BitsToF32,
  validateAudioSpscRingSab,
  type AudioCommandTransport,
  type AudioDspProfile,
  type AudioDspWasmExports,
  type AudioDspWasmSource,
  type AudioTelemetrySnapshot,
  type BrowserAudioGate04Options,
  type BrowserAudioGate04Result,
  type CommitAssetParams,
  type CompiledAudioDspSource,
  type PlayVoiceParams,
  type SetParamParams,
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
