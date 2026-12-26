import {
  AudioPacketScratchEncoder,
  AudioSampleFormat,
  BuiltinProceduralAssetId,
  type CommitAssetParams,
  type PlayVoiceParams,
  type UpdateVoiceSpatialParams,
} from './packets';
import {
  DEFAULT_SLAB_CAPACITY_BYTES,
  DEFAULT_USER_SLAB_START_OFFSET,
  PcmBankUploader,
  type UploadedAudioBankHandle,
  supportsWebCodecsOpusDecoder,
} from './pcm-uploader';
import {
  type AudioCommandTransport,
  type AudioTelemetrySnapshot,
  SabSpscAudioTransport,
  type TransferableMessagePortLike,
  TransferablePoolAudioTransport,
  createEmptyAudioTelemetry,
  createOptimalAudioTransport,
  f32ToU32Bits,
  readSabAudioTelemetry,
  u32BitsToF32,
} from './transports';
import {
  type AudioDspWasmExports,
  type AudioDspWasmSource,
  compileAudioDspModule,
  fetchAudioDspWasmBytes,
  instantiateAudioDspSync,
} from './wasm-loader';
import { AUDIO_QUANTUM_FRAMES_CONST } from './worklet-constants';
import workletEntryUrl from './worklet-entry.ts?worker&url';
import {
  AUDIO_WORKLET_PROCESSOR_SOURCE,
  ENGINE_AUDIO_WORKLET_PROCESSOR_NAME,
  EngineAudioWorkletKernel,
  PCM_CHUNK_HEADER_BYTES,
  PCM_CHUNK_MAX_PAYLOAD_BYTES,
  PCM_CHUNK_TOTAL_BYTES,
  PCM_CHUNK_TRANSFER_MAGIC,
  type WorkletDspReadyMessage,
  type WorkletInitMessage,
  createAudioWorkletModuleBlobUrl,
} from './worklet-processor';

export const AUDIO_WORKLET_MODULE_URL: string = workletEntryUrl;

export interface AudioEngineHostOptions {
  wasmUrlOrSource: AudioDspWasmSource;
  /** Optional explicit AudioContext sample rate; omit to use the OS/hardware native sample rate. */
  sampleRate?: number;
  latencyHint?: AudioContextLatencyCategory | number;
  forceTransferableFallback?: boolean;
  /** Optional custom worklet URL override; defaults to Vite 8 bundled CSP-safe `worklet-entry.ts?worker&url`. */
  workletModuleUrl?: string | URL;
  /** Max milliseconds to wait for `DSP_READY` handshake from AudioWorklet (default `5000`). */
  readyTimeoutMs?: number;
}

/**
 * Browser `AudioContext` + `AudioWorkletNode` Lifecycle Coordinator (`AudioEngineHost`).
 *
 * - Compiles `engine_audio_dsp.wasm` off the audio thread via `WebAssembly.compileStreaming`.
 * - Loads the CSP-safe Vite 8 bundled `worklet-entry.ts?worker&url` ES module (zero `blob:` URLs).
 * - Automatically selects Mode A (`65,792 B` `SharedArrayBuffer` SPSC ring) when `crossOriginIsolated`
 *   is active, or gracefully falls back to Mode B (`4 × 4,160 B` Zero-GC Transferable `ArrayBuffer` pool).
 * - Awaits deterministic `DSP_READY` handshake and synchronizes `PcmBankUploader`'s slab base offset.
 * - Exposes read-only `readTelemetry()` on Main Thread so Mode A SPSC single-producer ownership stays intact.
 */
export class AudioEngineHost {
  public readonly context: AudioContext;
  public readonly workletNode: AudioWorkletNode;
  public readonly transport: AudioCommandTransport;
  public readonly uploader: PcmBankUploader;
  public readonly encoder = new AudioPacketScratchEncoder();
  public readonly userSlabOffset: number;

  private readonly sabTelemetryView: Uint32Array | null;
  private readonly assetPort1: MessagePort | null;

  private constructor(
    context: AudioContext,
    workletNode: AudioWorkletNode,
    transport: AudioCommandTransport,
    uploader: PcmBankUploader,
    userSlabOffset: number,
    assetPort1: MessagePort | null,
  ) {
    this.context = context;
    this.workletNode = workletNode;
    this.transport = transport;
    this.uploader = uploader;
    this.userSlabOffset = userSlabOffset;
    this.assetPort1 = assetPort1;
    this.sabTelemetryView = transport.sharedRingBuffer
      ? new Uint32Array(transport.sharedRingBuffer)
      : null;
  }

  public static async create(options: AudioEngineHostOptions): Promise<AudioEngineHost> {
    const ctxOpts: AudioContextOptions = {
      latencyHint: options.latencyHint ?? 'interactive',
    };
    if (options.sampleRate !== undefined) {
      ctxOpts.sampleRate = options.sampleRate;
    }
    const context = new AudioContext(ctxOpts);

    let assetChannel: MessageChannel | null = null;
    let uploader: PcmBankUploader | null = null;
    let workletNode: AudioWorkletNode | null = null;
    let transport: AudioCommandTransport | null = null;

    try {
      const moduleUrl = options.workletModuleUrl
        ? options.workletModuleUrl.toString()
        : AUDIO_WORKLET_MODULE_URL;
      await context.audioWorklet.addModule(moduleUrl);

      const dspModule = await compileAudioDspModule(options.wasmUrlOrSource);
      workletNode = new AudioWorkletNode(context, ENGINE_AUDIO_WORKLET_PROCESSOR_NAME, {
        numberOfInputs: 0,
        numberOfOutputs: 1,
        outputChannelCount: [2],
      });
      workletNode.connect(context.destination);

      const canUseSab =
        !options.forceTransferableFallback &&
        Boolean(
          (globalThis as { crossOriginIsolated?: boolean }).crossOriginIsolated &&
            typeof SharedArrayBuffer !== 'undefined',
        );

      let resolveReady!: (msg: WorkletDspReadyMessage) => void;
      const readyPromise = new Promise<WorkletDspReadyMessage>((resolve) => {
        resolveReady = resolve;
      });
      const onControlPayload = (payload: unknown): void => {
        if (
          typeof payload === 'object' &&
          payload !== null &&
          'type' in payload &&
          (payload as WorkletDspReadyMessage).type === 'DSP_READY'
        ) {
          resolveReady(payload as WorkletDspReadyMessage);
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

      const initMsg: WorkletInitMessage = {
        type: 'INIT_DSP',
        dspModule,
        ringSab: transport.sharedRingBuffer,
        sampleRate: context.sampleRate,
        assetPort: assetChannel.port2 as unknown as TransferableMessagePortLike,
      };

      try {
        workletNode.port.postMessage(initMsg, [assetChannel.port2]);
      } catch {
        // Safari / embedded WebView `DataCloneError` guard on `WebAssembly.Module`:
        // works for ALL source types (`string` URL, `URL`, `Response`, `Uint8Array`, `ArrayBuffer`).
        const rawBytes = await fetchAudioDspWasmBytes(options.wasmUrlOrSource);
        workletNode.port.postMessage(
          {
            type: 'INIT_DSP',
            wasmBytes: rawBytes,
            ringSab: transport.sharedRingBuffer,
            sampleRate: context.sampleRate,
            assetPort: assetChannel.port2,
          },
          [rawBytes, assetChannel.port2],
        );
      }

      const timeoutMs = options.readyTimeoutMs ?? 5_000;
      let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
      const readyMsg = await Promise.race([
        readyPromise,
        new Promise<WorkletDspReadyMessage>((resolve) => {
          timeoutHandle = setTimeout(
            () =>
              resolve({
                type: 'DSP_READY',
                userSlabOffset: DEFAULT_USER_SLAB_START_OFFSET,
                slabCapacityBytes: DEFAULT_SLAB_CAPACITY_BYTES,
              }),
            timeoutMs,
          );
        }),
      ]);
      if (timeoutHandle !== undefined) {
        clearTimeout(timeoutHandle);
      }

      uploader.setUserSlabBaseOffset(readyMsg.userSlabOffset);

      return new AudioEngineHost(
        context,
        workletNode,
        transport,
        uploader,
        readyMsg.userSlabOffset,
        assetChannel.port1,
      );
    } catch (err) {
      uploader?.dispose();
      transport?.dispose?.();
      if (workletNode) {
        workletNode.port.onmessage = null;
        workletNode.disconnect();
      }
      assetChannel?.port1.close();
      assetChannel?.port2.close();
      await context.close().catch(() => {});
      throw err;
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
  }

  public async suspend(): Promise<void> {
    if (this.context.state === 'running') {
      await this.context.suspend();
    }
  }

  /**
   * Lock-free read-only telemetry snapshot (in Mode A reads SAB atomically without touching producer `head`).
   */
  public readTelemetry(
    out: AudioTelemetrySnapshot = createEmptyAudioTelemetry(),
  ): AudioTelemetrySnapshot {
    if (this.sabTelemetryView !== null) {
      return readSabAudioTelemetry(this.sabTelemetryView, out);
    }
    return this.transport.readTelemetry(out);
  }

  public async close(): Promise<void> {
    this.uploader.dispose();
    this.transport.dispose?.();
    this.workletNode.port.onmessage = null;
    this.workletNode.port.close?.();
    this.assetPort1?.close();
    this.workletNode.disconnect();
    if (this.context.state !== 'closed') {
      await this.context.close();
    }
  }
}

export {
  AUDIO_QUANTUM_FRAMES_CONST,
  AUDIO_WORKLET_PROCESSOR_SOURCE,
  AudioPacketScratchEncoder,
  AudioSampleFormat,
  BuiltinProceduralAssetId,
  DEFAULT_SLAB_CAPACITY_BYTES,
  DEFAULT_USER_SLAB_START_OFFSET,
  ENGINE_AUDIO_WORKLET_PROCESSOR_NAME,
  EngineAudioWorkletKernel,
  PCM_CHUNK_HEADER_BYTES,
  PCM_CHUNK_MAX_PAYLOAD_BYTES,
  PCM_CHUNK_TOTAL_BYTES,
  PCM_CHUNK_TRANSFER_MAGIC,
  PcmBankUploader,
  SabSpscAudioTransport,
  TransferablePoolAudioTransport,
  compileAudioDspModule,
  createAudioWorkletModuleBlobUrl,
  createEmptyAudioTelemetry,
  createOptimalAudioTransport,
  f32ToU32Bits,
  fetchAudioDspWasmBytes,
  instantiateAudioDspSync,
  readSabAudioTelemetry,
  supportsWebCodecsOpusDecoder,
  u32BitsToF32,
  type AudioCommandTransport,
  type AudioDspWasmExports,
  type AudioDspWasmSource,
  type AudioTelemetrySnapshot,
  type CommitAssetParams,
  type PlayVoiceParams,
  type TransferableMessagePortLike,
  type UpdateVoiceSpatialParams,
  type UploadedAudioBankHandle,
  type WorkletDspReadyMessage,
  type WorkletInitMessage,
};
