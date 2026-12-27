import {
  AUDIO_COMMAND_PACKET_U32_WORDS,
  AUDIO_HOST_FLAG_SUSPENDED,
  AUDIO_SPSC_MAGIC,
  AUDIO_SPSC_MASK,
  AUDIO_SPSC_TOTAL_BYTES,
  AUDIO_SPSC_U32_INDEX,
  AUDIO_TRANSFER_BATCH_BYTE_OFFSETS,
  AUDIO_TRANSFER_BATCH_CAPACITY,
  AUDIO_TRANSFER_BATCH_TOTAL_BYTES,
  AUDIO_WASM_INBOX_CAPACITY,
  AUDIO_WASM_MEMORY_BYTES,
  AudioOpcode,
} from '@gerry-engine/abi';
import {
  type TransferableMessagePortLike,
  validateAudioSpscRingSab,
} from './transports';
import { type AudioDspWasmExports, instantiateAudioDspSync } from './wasm-loader';
import { AUDIO_QUANTUM_FRAMES_CONST } from './worklet-constants';

export const PCM_CHUNK_TRANSFER_MAGIC = 0x5043_4d31 as const; // "PCM1"
export const PCM_CHUNK_HEADER_BYTES = 64 as const;
export const PCM_CHUNK_MAX_PAYLOAD_BYTES = 65_536 as const;
export const PCM_CHUNK_TOTAL_BYTES = 65_600 as const; // 64 + 65,536
export const PCM_CHUNK_ACK_OFFSET_WORDS = 4 as const;
export const PCM_CHUNK_TOKEN_OFFSET_WORDS = 5 as const;
export const PCM_CHUNK_ACK_OK = 1 as const;
export const PCM_CHUNK_ACK_REJECTED = 2 as const;

/** Zero-alloc Mode B circular command queue capacity (`512` packets = all 4 × 128 in-flight pool batches). */
const MODE_B_QUEUE_CAPACITY = 512 as const;
const MODE_B_QUEUE_MASK = MODE_B_QUEUE_CAPACITY - 1;
const QUANTUM_AVG_WINDOW = 8 as const;
/** Minimum single-quantum threshold (µs) above coarsened 1 ms Firefox/Safari Mode B timers before firing single-shot underrun. */
const COARSE_TIMER_FLOOR_US = 1_500 as const;
/** Single-quantum stall floor (µs) for integer 1 ms `Date.now()` fallback (Chromium AudioWorkletGlobalScope). */
const DATE_NOW_STALL_FLOOR_US = 4_000 as const;
/** Skip underrun accounting on the first 2 cold startup/JIT quanta (Liftoff/TurboFan + 64-voice burst). */
const UNDERRUN_WARMUP_QUANTA = 2 as const;

export interface WorkletInitMessage {
  type: 'INIT_DSP';
  dspModule?: WebAssembly.Module;
  wasmBytes?: ArrayBuffer;
  ringSab?: SharedArrayBuffer | null;
  sampleRate: number;
  assetPort?: TransferableMessagePortLike;
  suspended?: boolean;
}

export interface WorkletDspReadyMessage {
  type: 'DSP_READY';
  userSlabOffset: number;
  slabCapacityBytes: number;
}

export interface WorkletDspErrorMessage {
  type: 'DSP_ERROR';
  message: string;
}

export interface WorkletShutdownMessage {
  type: 'SHUTDOWN';
}

export interface WorkletSuspendedMessage {
  type: 'SUSPENDED';
  suspended: boolean;
}

export type WorkletControlMessage =
  | WorkletInitMessage
  | WorkletShutdownMessage
  | WorkletSuspendedMessage;

/**
 * Zero-GC AudioWorklet DSP Execution Core (`EngineAudioWorkletKernel`).
 *
 * - Runs identically inside browser `AudioWorkletProcessor` (`worklet-entry.ts`) AND Node/Vitest benchmarks.
 * - Caches `sabU32`, `wasmU32`, `wasmU8`, `outLView`, and `outRView` ONCE at `init()`.
 * - Never calls `.subarray()`, never allocates closures or objects inside `processQuantum()`.
 * - Supports arbitrary Web Audio 1.1 `renderSizeHint` block lengths (`64`, `128`, `256`, `512`, etc.)
 *   with accurate per-128-frame DSP timing, mono downmixing when `outChannelR` is absent,
 *   deterministic `SHUTDOWN` termination (`process()` returns `false`), and commit-ack replies.
 */
export class EngineAudioWorkletKernel {
  public exports: AudioDspWasmExports | null = null;

  private sabU32: Uint32Array | null = null;
  private wasmU32: Uint32Array | null = null;
  private wasmU8: Uint8Array | null = null;
  private outLView: Float32Array | null = null;
  private outRView: Float32Array | null = null;

  private readonly remL = new Float32Array(AUDIO_QUANTUM_FRAMES_CONST);
  private readonly remR = new Float32Array(AUDIO_QUANTUM_FRAMES_CONST);
  private remPos: number = AUDIO_QUANTUM_FRAMES_CONST;

  // Zero-alloc 512-packet (16 KiB) Mode B circular queue absorbing all 4 × 128 in-flight batches
  private readonly modeBQueue = new Uint32Array(
    MODE_B_QUEUE_CAPACITY * AUDIO_COMMAND_PACKET_U32_WORDS,
  );
  private modeBHead = 0;
  private modeBTail = 0;

  // Rolling 8-quantum timing ring hardening underrun detection against coarsened 1 ms Mode B clocks
  private readonly recentUsRing = new Float64Array(QUANTUM_AVG_WINDOW);
  private recentUsIdx = 0;
  private recentUsCount = 0;
  private recentUsSum = 0;
  private warmupQuantaRemaining = UNDERRUN_WARMUP_QUANTA;

  private inboxU32Base = 0;
  private telemU32Base = 0;
  private slabByteBase = 0;
  private slabCapacityBytes = 0;
  private userSlabOffset = 0;
  private quantumBudgetUs = (AUDIO_QUANTUM_FRAMES_CONST / 48_000) * 1_000_000;

  private localTail = 0;
  private pendingInboxCount = 0;
  private lastQuantumUsQ8 = 0;
  private emaQuantumMs = 0.12;
  private readonly hasPerfNow =
    typeof performance !== 'undefined' && typeof performance.now === 'function';

  private suspended = false;
  private shutdownRequested = false;

  private controlPort: TransferableMessagePortLike | null = null;
  private assetPort: TransferableMessagePortLike | null = null;
  private boundControlListener: ((data: unknown) => void) | null = null;
  private boundAssetListener: ((data: unknown) => void) | null = null;

  public get minUserSlabOffset(): number {
    return this.userSlabOffset;
  }

  public get isShutdown(): boolean {
    return this.shutdownRequested;
  }

  public initFromModule(
    dspModule: WebAssembly.Module,
    sampleRate: number,
    ringSab: SharedArrayBuffer | null = null,
  ): AudioDspWasmExports {
    const validatedSabU32 = ringSab ? validateAudioSpscRingSab(ringSab) : null;
    const exp = instantiateAudioDspSync(dspModule);
    const sr = Number.isFinite(sampleRate) && sampleRate > 0 ? sampleRate : 48_000;
    exp.dsp_init(sr);

    const memBuf = exp.memory.buffer;
    this.exports = exp;
    this.quantumBudgetUs = (AUDIO_QUANTUM_FRAMES_CONST / sr) * 1_000_000;
    this.wasmU32 = new Uint32Array(memBuf);
    this.wasmU8 = new Uint8Array(memBuf);
    this.inboxU32Base = exp.dsp_inbox_ptr() >>> 2;
    this.telemU32Base = exp.dsp_telemetry_ptr() >>> 2;
    this.slabByteBase = exp.dsp_slab_ptr() >>> 0;
    this.slabCapacityBytes = exp.dsp_slab_capacity_bytes() >>> 0;
    this.userSlabOffset = exp.dsp_user_slab_offset() >>> 0;
    this.outLView = new Float32Array(memBuf, exp.dsp_out_l_ptr(), AUDIO_QUANTUM_FRAMES_CONST);
    this.outRView = new Float32Array(memBuf, exp.dsp_out_r_ptr(), AUDIO_QUANTUM_FRAMES_CONST);
    this.remPos = AUDIO_QUANTUM_FRAMES_CONST;

    if (validatedSabU32 !== null) {
      this.sabU32 = validatedSabU32;
      this.localTail = Atomics.load(this.sabU32, AUDIO_SPSC_U32_INDEX.tail) >>> 0;
    } else {
      this.sabU32 = null;
      this.localTail = 0;
    }
    this.pendingInboxCount = 0;
    this.modeBHead = 0;
    this.modeBTail = 0;
    this.recentUsRing.fill(0);
    this.recentUsIdx = 0;
    this.recentUsCount = 0;
    this.recentUsSum = 0;
    this.warmupQuantaRemaining = UNDERRUN_WARMUP_QUANTA;
    this.lastQuantumUsQ8 = 0;
    this.emaQuantumMs = 0.12;
    this.shutdownRequested = false;
    return exp;
  }

  public attachControlPort(port: TransferableMessagePortLike): void {
    this.detachControlPort();
    this.controlPort = port;
    const onMsg = (data: unknown): void => this.handleControlMessage(data);
    this.boundControlListener = onMsg;
    if (typeof port.on === 'function') {
      port.on('message', onMsg);
    } else {
      port.onmessage = (ev: { data: unknown }) => onMsg(ev.data);
    }
  }

  public attachAssetPort(port: TransferableMessagePortLike): void {
    this.detachAssetPort();
    this.assetPort = port;
    const onMsg = (data: unknown): void => this.handleAssetChunkMessage(data);
    this.boundAssetListener = onMsg;
    if (typeof port.on === 'function') {
      port.on('message', onMsg);
    } else {
      port.onmessage = (ev: { data: unknown }) => onMsg(ev.data);
    }
  }

  private detachControlPort(closePort = false): void {
    const port = this.controlPort;
    if (!port) return;
    if (typeof port.off === 'function' && this.boundControlListener) {
      port.off('message', this.boundControlListener);
    } else {
      port.onmessage = null;
    }
    if (closePort) {
      port.close?.();
    }
    this.controlPort = null;
    this.boundControlListener = null;
  }

  private detachAssetPort(closePort = false): void {
    const port = this.assetPort;
    if (!port) return;
    if (typeof port.off === 'function' && this.boundAssetListener) {
      port.off('message', this.boundAssetListener);
    } else {
      port.onmessage = null;
    }
    if (closePort) {
      port.close?.();
    }
    this.assetPort = null;
    this.boundAssetListener = null;
  }

  /**
   * Handles initialization, `SHUTDOWN`, `SUSPENDED`, Mode B `4,160 B` Transferable command batches,
   * and `65,600 B` PCM/ADPCM pages. Executes strictly BETWEEN `process()` quanta on the worklet message loop.
   */
  public handleControlMessage(data: unknown): void {
    if (data instanceof ArrayBuffer) {
      if (data.byteLength === AUDIO_TRANSFER_BATCH_TOTAL_BYTES) {
        this.ingestModeBTransferBatch(data);
        return;
      }
      if (data.byteLength === PCM_CHUNK_TOTAL_BYTES) {
        this.ingestPcmChunkBuffer(data, this.controlPort);
        return;
      }
    }

    if (typeof data === 'object' && data !== null && 'type' in data) {
      const msg = data as WorkletControlMessage;
      if (msg.type === 'SHUTDOWN') {
        this.shutdownRequested = true;
        this.pendingInboxCount = 0;
        this.modeBHead = 0;
        this.modeBTail = 0;
        this.exports = null;
        this.wasmU32 = null;
        this.wasmU8 = null;
        this.outLView = null;
        this.outRView = null;
        this.sabU32 = null;
        this.detachAssetPort(true);
        this.detachControlPort(true);
        return;
      }
      if (msg.type === 'SUSPENDED') {
        this.suspended = Boolean(msg.suspended);
        return;
      }
      if (msg.type === 'INIT_DSP') {
        try {
          const mod =
            msg.dspModule ??
            (msg.wasmBytes ? new WebAssembly.Module(msg.wasmBytes) : undefined);
          if (!mod) {
            throw new Error(
              'INIT_DSP requires either WebAssembly.Module or wasmBytes ArrayBuffer',
            );
          }
          this.initFromModule(mod, msg.sampleRate, msg.ringSab ?? null);
          this.suspended = Boolean(msg.suspended);
          if (msg.assetPort) {
            this.attachAssetPort(msg.assetPort);
          }
          if (this.controlPort !== null) {
            const readyMsg: WorkletDspReadyMessage = {
              type: 'DSP_READY',
              userSlabOffset: this.userSlabOffset,
              slabCapacityBytes: this.slabCapacityBytes,
            };
            this.controlPort.postMessage(readyMsg);
          }
        } catch (err) {
          const errMsg: WorkletDspErrorMessage = {
            type: 'DSP_ERROR',
            message: err instanceof Error ? err.message : String(err),
          };
          if (this.controlPort !== null) {
            this.controlPort.postMessage(errMsg);
          } else {
            throw err;
          }
        }
      }
    }
  }

  public handleAssetChunkMessage(data: unknown): void {
    if (data instanceof ArrayBuffer && data.byteLength === PCM_CHUNK_TOTAL_BYTES) {
      this.ingestPcmChunkBuffer(data, this.assetPort);
    }
  }

  private ingestModeBTransferBatch(buf: ArrayBuffer): void {
    const wasmU32 = this.wasmU32;
    if (wasmU32 !== null) {
      const batchU32 = new Uint32Array(buf);
      if (batchU32[AUDIO_TRANSFER_BATCH_BYTE_OFFSETS.magic >>> 2] === AUDIO_SPSC_MAGIC) {
        const rawCount = batchU32[AUDIO_TRANSFER_BATCH_BYTE_OFFSETS.packetCount >>> 2]! >>> 0;
        // Clamp strictly to `AUDIO_TRANSFER_BATCH_CAPACITY (128)` so malformed headers cannot read OOB!
        const count =
          rawCount > AUDIO_TRANSFER_BATCH_CAPACITY ? AUDIO_TRANSFER_BATCH_CAPACITY : rawCount;
        const srcBase = AUDIO_TRANSFER_BATCH_BYTE_OFFSETS.packets >>> 2;
        const q = this.modeBQueue;
        let head = this.modeBHead >>> 0;
        const tail = this.modeBTail >>> 0;
        let dropped = 0;

        if (!this.suspended) {
          for (let p = 0; p < count; p++) {
            if (((head - tail) >>> 0) >= MODE_B_QUEUE_CAPACITY) {
              dropped += count - p;
              break;
            }
            const src = srcBase + (p << 3);
            const dst = (head & MODE_B_QUEUE_MASK) << 3;
            q[dst] = batchU32[src]!;
            q[dst + 1] = batchU32[src + 1]!;
            q[dst + 2] = batchU32[src + 2]!;
            q[dst + 3] = batchU32[src + 3]!;
            q[dst + 4] = batchU32[src + 4]!;
            q[dst + 5] = batchU32[src + 5]!;
            q[dst + 6] = batchU32[src + 6]!;
            q[dst + 7] = batchU32[src + 7]!;
            head = (head + 1) >>> 0;
          }
        } else {
          // While suspended, filter out transient PlayVoice/UpdateVoiceSpatial so queue never floods,
          // and report any overflow past 512 packets instead of dropping silently.
          for (let p = 0; p < count; p++) {
            const src = srcBase + (p << 3);
            const word0 = batchU32[src]! >>> 0;
            const op = word0 & 0xff;
            const isTransientPlay = op === AudioOpcode.PlayVoice && ((word0 >>> 14) & 1) === 0;
            if (isTransientPlay || op === AudioOpcode.UpdateVoiceSpatial || op === AudioOpcode.Nop) {
              continue;
            }
            if (((head - tail) >>> 0) < MODE_B_QUEUE_CAPACITY) {
              const dst = (head & MODE_B_QUEUE_MASK) << 3;
              q[dst] = word0;
              q[dst + 1] = batchU32[src + 1]!;
              q[dst + 2] = batchU32[src + 2]!;
              q[dst + 3] = batchU32[src + 3]!;
              q[dst + 4] = batchU32[src + 4]!;
              q[dst + 5] = batchU32[src + 5]!;
              q[dst + 6] = batchU32[src + 6]!;
              q[dst + 7] = batchU32[src + 7]!;
              head = (head + 1) >>> 0;
            } else {
              dropped++;
            }
          }
        }
        this.modeBHead = head;
        if (dropped > 0) {
          this.exports?.dsp_report_underrun?.(dropped);
        }

        // Stamp latest AudioWorklet telemetry into bytes 16..40 before returning ownership
        const tBase = this.telemU32Base;
        batchU32[AUDIO_TRANSFER_BATCH_BYTE_OFFSETS.activeVoices >>> 2] = wasmU32[tBase]!;
        batchU32[AUDIO_TRANSFER_BATCH_BYTE_OFFSETS.quantumUsQ8 >>> 2] = this.lastQuantumUsQ8;
        batchU32[AUDIO_TRANSFER_BATCH_BYTE_OFFSETS.peakLBits >>> 2] = wasmU32[tBase + 2]!;
        batchU32[AUDIO_TRANSFER_BATCH_BYTE_OFFSETS.peakRBits >>> 2] = wasmU32[tBase + 3]!;
        batchU32[AUDIO_TRANSFER_BATCH_BYTE_OFFSETS.underrunCount >>> 2] = wasmU32[tBase + 4]!;
        batchU32[AUDIO_TRANSFER_BATCH_BYTE_OFFSETS.streamRefillMask >>> 2] = wasmU32[tBase + 5]!;
      }
    }

    if (this.controlPort !== null) {
      this.controlPort.postMessage(buf, [buf]);
    }
  }

  /**
   * Copies a `<= 64 KiB` PCM/ADPCM page into `DSP_SAMPLE_SLAB` (`~2.5 µs` `memcpy`), rejects writes
   * overlapping the built-in procedural SFX bank (`< userSlabOffset`), commits `CommitAsset`
   * immediately via `dsp_commit_asset_direct` (immune to `suspended` AudioContext inbox overflow!),
   * stamps the commit ack status (`PCM_CHUNK_ACK_OK` / `PCM_CHUNK_ACK_REJECTED`) into `hdrU32[4]`,
   * and returns the `65,600 B` `ArrayBuffer` to `PcmBankUploader`'s pool.
   */
  private ingestPcmChunkBuffer(
    buf: ArrayBuffer,
    replyPort: TransferableMessagePortLike | null,
  ): void {
    const wasmU8 = this.wasmU8;
    const wasmU32 = this.wasmU32;
    const exp = this.exports;
    if (wasmU8 !== null && wasmU32 !== null && exp !== null) {
      const hdrU32 = new Uint32Array(buf, 0, 16);
      if (hdrU32[0] === PCM_CHUNK_TRANSFER_MAGIC) {
        const slabRelOffset = hdrU32[1]! >>> 0;
        const byteLen = hdrU32[2]! >>> 0;
        const hasCommitPacket = hdrU32[3]! >>> 0;

        if (
          byteLen <= PCM_CHUNK_MAX_PAYLOAD_BYTES &&
          slabRelOffset >= this.userSlabOffset &&
          slabRelOffset + byteLen <= this.slabCapacityBytes
        ) {
          const srcPayload = new Uint8Array(buf, PCM_CHUNK_HEADER_BYTES, byteLen);
          wasmU8.set(srcPayload, this.slabByteBase + slabRelOffset);

          if (hasCommitPacket === 1) {
            let committed = false;
            if (typeof exp.dsp_commit_asset_direct === 'function') {
              // Packet words 8..15 mirror `AudioCommandPacket` + `AudioAssetCommitPayload` layout:
              // hdrU32[9] = assetId, [10] = slabByteOffset, [11] = sampleFrames,
              // [12] = loopStartFrame, [13] = loopEndFrame, [14] = sampleRateHz, [15] = enc & 0xFFFF
              committed =
                (exp.dsp_commit_asset_direct(
                  hdrU32[9]! >>> 0,
                  hdrU32[10]! >>> 0,
                  hdrU32[11]! >>> 0,
                  hdrU32[12]! >>> 0,
                  hdrU32[13]! >>> 0,
                  hdrU32[14]! >>> 0,
                  hdrU32[15]! & 0xffff,
                ) >>>
                  0) ===
                1;
            } else if (this.pendingInboxCount < AUDIO_WASM_INBOX_CAPACITY) {
              const dstWord =
                this.inboxU32Base + this.pendingInboxCount * AUDIO_COMMAND_PACKET_U32_WORDS;
              for (let w = 0; w < 8; w++) {
                wasmU32[dstWord + w] = hdrU32[8 + w]!;
              }
              this.pendingInboxCount++;
              committed = true;
            }
            hdrU32[PCM_CHUNK_ACK_OFFSET_WORDS] = committed
              ? PCM_CHUNK_ACK_OK
              : PCM_CHUNK_ACK_REJECTED;
          }
        } else if (hasCommitPacket === 1) {
          hdrU32[PCM_CHUNK_ACK_OFFSET_WORDS] = PCM_CHUNK_ACK_REJECTED;
        }
      }
    } else {
      const hdrU32 = new Uint32Array(buf, 0, 16);
      if (hdrU32[0] === PCM_CHUNK_TRANSFER_MAGIC && hdrU32[3] === 1) {
        hdrU32[PCM_CHUNK_ACK_OFFSET_WORDS] = PCM_CHUNK_ACK_REJECTED;
      }
    }

    if (replyPort !== null) {
      replyPort.postMessage(buf, [buf]);
    }
  }

  /**
   * Executes exactly one 128-sample Wasm DSP quantum, accurately timing `dsp_process_quantum()`
   * internally (invariant to `renderSizeHint` block size!) and publishing SAB telemetry.
   */
  private runSingleQuantum128(overrideElapsedUs?: number): void {
    const exp = this.exports!;
    const wasmU32 = this.wasmU32!;
    let packetCount = this.pendingInboxCount;

    // Drain Mode B 512-slot circular queue (up to `room` = 256 per quantum, preserving surplus bursts!)
    const modeBAvail = (this.modeBHead - this.modeBTail) >>> 0;
    if (modeBAvail > 0) {
      const roomB = AUDIO_WASM_INBOX_CAPACITY - packetCount;
      const toReadB = modeBAvail > roomB ? roomB : modeBAvail;
      if (toReadB > 0) {
        const q = this.modeBQueue;
        let tailB = this.modeBTail >>> 0;
        let dst = this.inboxU32Base + (packetCount << 3);
        for (let p = 0; p < toReadB; p++) {
          const src = (tailB & MODE_B_QUEUE_MASK) << 3;
          wasmU32[dst] = q[src]!;
          wasmU32[dst + 1] = q[src + 1]!;
          wasmU32[dst + 2] = q[src + 2]!;
          wasmU32[dst + 3] = q[src + 3]!;
          wasmU32[dst + 4] = q[src + 4]!;
          wasmU32[dst + 5] = q[src + 5]!;
          wasmU32[dst + 6] = q[src + 6]!;
          wasmU32[dst + 7] = q[src + 7]!;
          dst += 8;
          tailB = (tailB + 1) >>> 0;
        }
        this.modeBTail = tailB;
        packetCount += toReadB;
      }
    }

    const sabU32 = this.sabU32;

    if (sabU32 !== null) {
      const head = Atomics.load(sabU32, AUDIO_SPSC_U32_INDEX.head) >>> 0;
      const tail = this.localTail >>> 0;
      const avail = (head - tail) >>> 0;
      const room = AUDIO_WASM_INBOX_CAPACITY - packetCount;
      // Draining up to `room` (256) packets per quantum leaves surplus bursts safely in the 2,048-slot ring
      // for the next quantum (`2.67 ms` later) without dropping packets or firing false underruns!
      const toRead = avail > room ? room : avail;

      if (toRead > 0) {
        // In Mode A (SAB SPSC), atomic `hostFlags` is the single authoritative suspended state so
        // resuming never races ahead of async `MessagePort` `{ type: 'SUSPENDED', suspended: false }`.
        const isSuspended =
          ((Atomics.load(sabU32, AUDIO_SPSC_U32_INDEX.hostFlags) >>> 0) &
            AUDIO_HOST_FLAG_SUSPENDED) !==
          0;
        let dst = this.inboxU32Base + (packetCount << 3);
        const slotsBase = AUDIO_SPSC_U32_INDEX.slotsBase;
        let copied = 0;
        if (!isSuspended) {
          for (let p = 0; p < toRead; p++) {
            const src = slotsBase + (((tail + p) & AUDIO_SPSC_MASK) << 3);
            wasmU32[dst] = sabU32[src]!;
            wasmU32[dst + 1] = sabU32[src + 1]!;
            wasmU32[dst + 2] = sabU32[src + 2]!;
            wasmU32[dst + 3] = sabU32[src + 3]!;
            wasmU32[dst + 4] = sabU32[src + 4]!;
            wasmU32[dst + 5] = sabU32[src + 5]!;
            wasmU32[dst + 6] = sabU32[src + 6]!;
            wasmU32[dst + 7] = sabU32[src + 7]!;
            dst += 8;
          }
          copied = toRead;
        } else {
          for (let p = 0; p < toRead; p++) {
            const src = slotsBase + (((tail + p) & AUDIO_SPSC_MASK) << 3);
            const word0 = sabU32[src]! >>> 0;
            const op = word0 & 0xff;
            const isTransientPlay = op === AudioOpcode.PlayVoice && ((word0 >>> 14) & 1) === 0;
            if (isTransientPlay || op === AudioOpcode.UpdateVoiceSpatial || op === AudioOpcode.Nop) {
              continue;
            }
            wasmU32[dst] = word0;
            wasmU32[dst + 1] = sabU32[src + 1]!;
            wasmU32[dst + 2] = sabU32[src + 2]!;
            wasmU32[dst + 3] = sabU32[src + 3]!;
            wasmU32[dst + 4] = sabU32[src + 4]!;
            wasmU32[dst + 5] = sabU32[src + 5]!;
            wasmU32[dst + 6] = sabU32[src + 6]!;
            wasmU32[dst + 7] = sabU32[src + 7]!;
            dst += 8;
            copied++;
          }
        }
        const newTail = (tail + toRead) >>> 0;
        this.localTail = newTail;
        Atomics.store(sabU32, AUDIO_SPSC_U32_INDEX.tail, newTail);
        packetCount += copied;
      }
    }

    this.pendingInboxCount = 0;

    let measuredUs: number;
    let rawElapsedUs: number;
    if (overrideElapsedUs !== undefined) {
      exp.dsp_process_quantum(packetCount);
      rawElapsedUs = Math.max(0, overrideElapsedUs);
      measuredUs = rawElapsedUs;
    } else if (this.hasPerfNow) {
      const t0 = performance.now();
      exp.dsp_process_quantum(packetCount);
      rawElapsedUs = Math.max(0, (performance.now() - t0) * 1000);
      measuredUs = rawElapsedUs > 1 ? rawElapsedUs : 1;
    } else {
      const t0 = Date.now();
      exp.dsp_process_quantum(packetCount);
      const dtMs = Math.max(0, Date.now() - t0);
      rawElapsedUs = dtMs * 1000;
      // Cap EMA contribution at 20 ms while keeping raw `dtMs` for immediate single-stall detection!
      this.emaQuantumMs = this.emaQuantumMs * (127 / 128) + Math.min(dtMs, 20) * (1 / 128);
      const estUs = this.emaQuantumMs * 1000;
      measuredUs = estUs > 1 ? estUs : 1;
    }

    // Skip underrun accounting during the first 2 cold startup/JIT quanta (Quantum 0 page-faults +
    // initial 64-voice burst in OfflineAudioContext / cold AudioWorklet), then track both 8-quantum
    // rolling average (catches sustained overload) and severe single-quantum stalls.
    if (this.warmupQuantaRemaining > 0) {
      this.warmupQuantaRemaining--;
    } else {
      const oldVal = this.recentUsRing[this.recentUsIdx]!;
      this.recentUsRing[this.recentUsIdx] = rawElapsedUs;
      this.recentUsSum += rawElapsedUs - oldVal;
      this.recentUsIdx = (this.recentUsIdx + 1) % QUANTUM_AVG_WINDOW;
      if (this.recentUsCount < QUANTUM_AVG_WINDOW) {
        this.recentUsCount++;
      }
      const rollingAvgUs = this.recentUsSum / this.recentUsCount;
      const singleStallThresholdUs =
        overrideElapsedUs !== undefined
          ? this.quantumBudgetUs
          : this.hasPerfNow
            ? Math.max(this.quantumBudgetUs, COARSE_TIMER_FLOOR_US)
            : Math.max(this.quantumBudgetUs * 2, DATE_NOW_STALL_FLOOR_US);
      if (
        rawElapsedUs > singleStallThresholdUs ||
        (this.recentUsCount === QUANTUM_AVG_WINDOW && rollingAvgUs > this.quantumBudgetUs)
      ) {
        exp.dsp_report_underrun?.(1);
      }
    }

    const qUsQ8 = Math.round(Math.max(0, measuredUs) * 256) >>> 0;
    this.lastQuantumUsQ8 = qUsQ8;
    const tBase = this.telemU32Base;
    wasmU32[tBase + 1] = qUsQ8;

    if (sabU32 !== null) {
      Atomics.store(sabU32, AUDIO_SPSC_U32_INDEX.activeVoices, wasmU32[tBase]!);
      Atomics.store(sabU32, AUDIO_SPSC_U32_INDEX.quantumUsQ8, qUsQ8);
      Atomics.store(sabU32, AUDIO_SPSC_U32_INDEX.peakLBits, wasmU32[tBase + 2]!);
      Atomics.store(sabU32, AUDIO_SPSC_U32_INDEX.peakRBits, wasmU32[tBase + 3]!);
      Atomics.store(sabU32, AUDIO_SPSC_U32_INDEX.underrunCount, wasmU32[tBase + 4]!);
      Atomics.store(sabU32, AUDIO_SPSC_U32_INDEX.streamRefillMask, wasmU32[tBase + 5]!);
    }
  }

  /**
   * Hard real-time render quantum execution (`2.666 ms` budget @ 48 kHz for 128 frames).
   * STRICT ZERO-ALLOCATION INVARIANT: 0 `.subarray()`, 0 `new TypedArray()`, 0 object literals.
   * - Returns `false` once `{ type: 'SHUTDOWN' }` is received so `AudioWorkletNode` releases Wasm memory.
   * - Downmixes `0.5 * (L + R)` when `outChannelR` is absent (mono speaker / mobile fallback).
   * - Handles both standard `128`-frame blocks (zero-copy fast path) and arbitrary Web Audio 1.1
   *   `renderSizeHint` block sizes (`64`, `256`, `512`, etc.) cleanly without `RangeError`.
   */
  public processQuantum(
    outChannelL: Float32Array,
    outChannelR?: Float32Array,
    overrideElapsedUs?: number,
  ): boolean {
    if (this.shutdownRequested) {
      outChannelL.fill(0);
      if (outChannelR) outChannelR.fill(0);
      return false;
    }

    const exp = this.exports;
    const wasmU32 = this.wasmU32;
    const outL = this.outLView;
    const outR = this.outRView;

    if (exp === null || wasmU32 === null || outL === null || outR === null) {
      outChannelL.fill(0);
      if (outChannelR) outChannelR.fill(0);
      return true;
    }

    const framesNeeded = outChannelL.length;

    // Fast path: standard 128-frame quantum with empty carry buffer -> zero extra copy!
    if (framesNeeded === AUDIO_QUANTUM_FRAMES_CONST && this.remPos === AUDIO_QUANTUM_FRAMES_CONST) {
      this.runSingleQuantum128(overrideElapsedUs);
      if (outChannelR) {
        outChannelL.set(outL);
        outChannelR.set(outR);
      } else {
        for (let i = 0; i < AUDIO_QUANTUM_FRAMES_CONST; i++) {
          outChannelL[i] = 0.5 * (outL[i]! + outR[i]!);
        }
      }
      return true;
    }

    // Variable render quantum path (`renderSizeHint != 128`, e.g. 64 / 192 / 256 / 512)
    let written = 0;
    const remL = this.remL;
    const remR = this.remR;

    while (written < framesNeeded) {
      if (this.remPos < AUDIO_QUANTUM_FRAMES_CONST) {
        const avail = AUDIO_QUANTUM_FRAMES_CONST - this.remPos;
        const need = framesNeeded - written;
        const n = avail < need ? avail : need;
        const srcOff = this.remPos;
        if (outChannelR) {
          for (let i = 0; i < n; i++) {
            outChannelL[written + i] = remL[srcOff + i]!;
            outChannelR[written + i] = remR[srcOff + i]!;
          }
        } else {
          for (let i = 0; i < n; i++) {
            outChannelL[written + i] = 0.5 * (remL[srcOff + i]! + remR[srcOff + i]!);
          }
        }
        this.remPos += n;
        written += n;
        continue;
      }

      this.runSingleQuantum128(overrideElapsedUs);
      const remaining = framesNeeded - written;
      if (remaining >= AUDIO_QUANTUM_FRAMES_CONST) {
        if (outChannelR) {
          for (let i = 0; i < AUDIO_QUANTUM_FRAMES_CONST; i++) {
            outChannelL[written + i] = outL[i]!;
            outChannelR[written + i] = outR[i]!;
          }
        } else {
          for (let i = 0; i < AUDIO_QUANTUM_FRAMES_CONST; i++) {
            outChannelL[written + i] = 0.5 * (outL[i]! + outR[i]!);
          }
        }
        written += AUDIO_QUANTUM_FRAMES_CONST;
      } else {
        if (outChannelR) {
          for (let i = 0; i < remaining; i++) {
            outChannelL[written + i] = outL[i]!;
            outChannelR[written + i] = outR[i]!;
          }
        } else {
          for (let i = 0; i < remaining; i++) {
            outChannelL[written + i] = 0.5 * (outL[i]! + outR[i]!);
          }
        }
        for (let i = remaining; i < AUDIO_QUANTUM_FRAMES_CONST; i++) {
          remL[i] = outL[i]!;
          remR[i] = outR[i]!;
        }
        this.remPos = remaining;
        written += remaining;
      }
    }

    return true;
  }
}

export const ENGINE_AUDIO_WORKLET_PROCESSOR_NAME = 'gerry-audio-dsp-processor' as const;

/**
 * Legacy inline JS worklet source retained only for backward compatibility when callers cannot
 * load the CSP-safe Vite 8 bundled ES module (`worklet-entry.ts?worker&url` / `AUDIO_WORKLET_MODULE_URL`).
 * Uses ZERO `TextDecoder`, ZERO `fetch`, ZERO `.subarray()` inside `process()`, and mirrors
 * Wave 1's 128B Apple Silicon isolated `AudioSpscRingBuffer` offsets (`tail@u32[32]`, `telemetry@u32[48..53]`).
 */
export const AUDIO_WORKLET_PROCESSOR_SOURCE = `
class EngineAudioDspProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.exports = null;
    this.sabU32 = null;
    this.wasmU32 = null;
    this.wasmU8 = null;
    this.outLView = null;
    this.outRView = null;
    this.remL = new Float32Array(128);
    this.remR = new Float32Array(128);
    this.remPos = 128;
    this.modeBQueue = new Uint32Array(${MODE_B_QUEUE_CAPACITY * AUDIO_COMMAND_PACKET_U32_WORDS});
    this.modeBHead = 0;
    this.modeBTail = 0;
    this.recentUsRing = new Float64Array(${QUANTUM_AVG_WINDOW});
    this.recentUsIdx = 0;
    this.recentUsCount = 0;
    this.recentUsSum = 0;
    this.warmupQuantaRemaining = ${UNDERRUN_WARMUP_QUANTA};
    this.inboxU32Base = 0;
    this.telemU32Base = 0;
    this.slabByteBase = 0;
    this.slabCapacityBytes = 0;
    this.userSlabOffset = 0;
    this.quantumBudgetUs = (128 / 48000) * 1000000;
    this.localTail = 0;
    this.pendingInboxCount = 0;
    this.lastQuantumUsQ8 = 0;
    this.emaQuantumMs = 0.12;
    this.hasPerfNow = typeof performance !== 'undefined' && typeof performance.now === 'function';
    this.suspended = false;
    this.shutdown = false;
    this.assetPort = null;
    this.port.onmessage = (ev) => this._onControl(ev.data);
  }

  _onControl(data) {
    if (data instanceof ArrayBuffer) {
      if (data.byteLength === ${AUDIO_TRANSFER_BATCH_TOTAL_BYTES}) { this._ingestBatch(data); return; }
      if (data.byteLength === ${PCM_CHUNK_TOTAL_BYTES}) { this._ingestPcm(data, this.port); return; }
    }
    if (data && data.type === 'SHUTDOWN') {
      this.shutdown = true;
      this.pendingInboxCount = 0;
      this.modeBHead = 0;
      this.modeBTail = 0;
      this.exports = null;
      this.wasmU32 = null;
      this.wasmU8 = null;
      this.outLView = null;
      this.outRView = null;
      this.sabU32 = null;
      if (this.assetPort) {
        this.assetPort.onmessage = null;
        if (typeof this.assetPort.close === 'function') this.assetPort.close();
        this.assetPort = null;
      }
      this.port.onmessage = null;
      if (typeof this.port.close === 'function') this.port.close();
      return;
    }
    if (data && data.type === 'SUSPENDED') {
      this.suspended = Boolean(data.suspended);
      return;
    }
    if (data && data.type === 'INIT_DSP') {
      try {
        const mod = data.dspModule || (data.wasmBytes ? new WebAssembly.Module(data.wasmBytes) : null);
        if (!mod) throw new Error('INIT_DSP requires dspModule or wasmBytes');
        let validatedSab = null;
        if (data.ringSab) {
          if (data.ringSab.byteLength < ${AUDIO_SPSC_TOTAL_BYTES}) throw new RangeError('Undersized ringSab');
          const probe = new Uint32Array(data.ringSab);
          if ((Atomics.load(probe, ${AUDIO_SPSC_U32_INDEX.magic}) >>> 0) !== ${AUDIO_SPSC_MAGIC}) throw new RangeError('Invalid ringSab magic');
          if ((Atomics.load(probe, ${AUDIO_SPSC_U32_INDEX.capacityMask}) >>> 0) !== ${AUDIO_SPSC_MASK}) throw new RangeError('Invalid ringSab mask');
          validatedSab = probe;
        }
        const inst = new WebAssembly.Instance(mod, {});
        const exp = inst.exports;
        if (!exp.memory || exp.memory.buffer.byteLength !== ${AUDIO_WASM_MEMORY_BYTES}) {
          throw new Error('Invalid gerry_audio_dsp.wasm memory size');
        }
        if (
          typeof exp.dsp_init !== 'function' ||
          typeof exp.dsp_process_quantum !== 'function' ||
          typeof exp.dsp_inbox_ptr !== 'function' ||
          typeof exp.dsp_telemetry_ptr !== 'function' ||
          typeof exp.dsp_out_l_ptr !== 'function' ||
          typeof exp.dsp_out_r_ptr !== 'function' ||
          typeof exp.dsp_slab_ptr !== 'function' ||
          typeof exp.dsp_slab_capacity_bytes !== 'function' ||
          typeof exp.dsp_user_slab_offset !== 'function'
        ) {
          throw new Error('Missing mandatory C-ABI exports on gerry_audio_dsp.wasm');
        }
        const slabPtr = exp.dsp_slab_ptr() >>> 0;
        const slabCap = exp.dsp_slab_capacity_bytes() >>> 0;
        if (
          exp.dsp_inbox_ptr() % 32 !== 0 ||
          exp.dsp_telemetry_ptr() % 64 !== 0 ||
          exp.dsp_out_l_ptr() % 64 !== 0 ||
          exp.dsp_out_r_ptr() % 64 !== 0 ||
          slabPtr % 64 !== 0 ||
          slabCap === 0 ||
          slabPtr + slabCap > ${AUDIO_WASM_MEMORY_BYTES}
        ) {
          throw new Error('Unaligned or out-of-bounds static buffer pointer in gerry_audio_dsp.wasm');
        }
        const sr = (typeof sampleRate === 'number' && Number.isFinite(sampleRate) && sampleRate > 0)
          ? sampleRate
          : (Number.isFinite(data.sampleRate) && data.sampleRate > 0 ? data.sampleRate : 48000);
        exp.dsp_init(sr);
        const buf = exp.memory.buffer;
        this.exports = exp;
        this.quantumBudgetUs = (128 / sr) * 1000000;
        this.wasmU32 = new Uint32Array(buf);
        this.wasmU8 = new Uint8Array(buf);
        this.inboxU32Base = exp.dsp_inbox_ptr() >>> 2;
        this.telemU32Base = exp.dsp_telemetry_ptr() >>> 2;
        this.slabByteBase = slabPtr;
        this.slabCapacityBytes = slabCap;
        this.userSlabOffset = exp.dsp_user_slab_offset() >>> 0;
        this.outLView = new Float32Array(buf, exp.dsp_out_l_ptr(), 128);
        this.outRView = new Float32Array(buf, exp.dsp_out_r_ptr(), 128);
        this.sabU32 = validatedSab;
        this.localTail = validatedSab !== null ? (Atomics.load(validatedSab, ${AUDIO_SPSC_U32_INDEX.tail}) >>> 0) : 0;
        this.pendingInboxCount = 0;
        this.modeBHead = 0;
        this.modeBTail = 0;
        this.recentUsRing.fill(0);
        this.recentUsIdx = 0;
        this.recentUsCount = 0;
        this.recentUsSum = 0;
        this.warmupQuantaRemaining = ${UNDERRUN_WARMUP_QUANTA};
        this.lastQuantumUsQ8 = 0;
        this.emaQuantumMs = 0.12;
        this.remPos = 128;
        this.suspended = Boolean(data.suspended);
        this.shutdown = false;
        if (data.assetPort) {
          this.assetPort = data.assetPort;
          this.assetPort.onmessage = (e) => {
            if (e.data instanceof ArrayBuffer && e.data.byteLength === ${PCM_CHUNK_TOTAL_BYTES}) {
              this._ingestPcm(e.data, this.assetPort);
            }
          };
        }
        this.port.postMessage({ type: 'DSP_READY', userSlabOffset: this.userSlabOffset, slabCapacityBytes: this.slabCapacityBytes });
      } catch (err) {
        this.port.postMessage({ type: 'DSP_ERROR', message: err && err.message ? err.message : String(err) });
      }
    }
  }

  _ingestBatch(buf) {
    const wasmU32 = this.wasmU32;
    if (wasmU32 !== null) {
      const b = new Uint32Array(buf);
      if (b[${AUDIO_TRANSFER_BATCH_BYTE_OFFSETS.magic >>> 2}] === ${AUDIO_SPSC_MAGIC}) {
        const rawCount = b[${AUDIO_TRANSFER_BATCH_BYTE_OFFSETS.packetCount >>> 2}] >>> 0;
        const count = rawCount > ${AUDIO_TRANSFER_BATCH_CAPACITY} ? ${AUDIO_TRANSFER_BATCH_CAPACITY} : rawCount;
        const q = this.modeBQueue;
        let head = this.modeBHead >>> 0;
        const tail = this.modeBTail >>> 0;
        let dropped = 0;
        const pktBase = ${AUDIO_TRANSFER_BATCH_BYTE_OFFSETS.packets >>> 2};
        if (!this.suspended) {
          for (let p = 0; p < count; p++) {
            if (((head - tail) >>> 0) >= ${MODE_B_QUEUE_CAPACITY}) { dropped += count - p; break; }
            const src = pktBase + (p << 3);
            const dst = (head & ${MODE_B_QUEUE_MASK}) << 3;
            for (let w = 0; w < 8; w++) q[dst + w] = b[src + w];
            head = (head + 1) >>> 0;
          }
        } else {
          for (let p = 0; p < count; p++) {
            const off = pktBase + (p << 3);
            const w0 = b[off] >>> 0;
            const op = w0 & 0xff;
            if ((op === ${AudioOpcode.PlayVoice} && ((w0 >>> 14) & 1) === 0) || op === ${AudioOpcode.UpdateVoiceSpatial} || op === ${AudioOpcode.Nop}) continue;
            if (((head - tail) >>> 0) < ${MODE_B_QUEUE_CAPACITY}) {
              const dst = (head & ${MODE_B_QUEUE_MASK}) << 3;
              for (let w = 0; w < 8; w++) q[dst + w] = b[off + w];
              head = (head + 1) >>> 0;
            } else {
              dropped++;
            }
          }
        }
        this.modeBHead = head;
        if (dropped > 0 && this.exports && typeof this.exports.dsp_report_underrun === 'function') {
          this.exports.dsp_report_underrun(dropped);
        }
        const t = this.telemU32Base;
        b[${AUDIO_TRANSFER_BATCH_BYTE_OFFSETS.activeVoices >>> 2}] = wasmU32[t];
        b[${AUDIO_TRANSFER_BATCH_BYTE_OFFSETS.quantumUsQ8 >>> 2}] = this.lastQuantumUsQ8;
        b[${AUDIO_TRANSFER_BATCH_BYTE_OFFSETS.peakLBits >>> 2}] = wasmU32[t + 2];
        b[${AUDIO_TRANSFER_BATCH_BYTE_OFFSETS.peakRBits >>> 2}] = wasmU32[t + 3];
        b[${AUDIO_TRANSFER_BATCH_BYTE_OFFSETS.underrunCount >>> 2}] = wasmU32[t + 4];
        b[${AUDIO_TRANSFER_BATCH_BYTE_OFFSETS.streamRefillMask >>> 2}] = wasmU32[t + 5];
      }
    }
    this.port.postMessage(buf, [buf]);
  }

  _ingestPcm(buf, replyPort) {
    const wasmU8 = this.wasmU8, wasmU32 = this.wasmU32, exp = this.exports;
    if (wasmU8 !== null && wasmU32 !== null && exp !== null) {
      const hdr = new Uint32Array(buf, 0, 16);
      if (hdr[0] === ${PCM_CHUNK_TRANSFER_MAGIC}) {
        const off = hdr[1] >>> 0, len = hdr[2] >>> 0, commit = hdr[3] >>> 0;
        if (len <= ${PCM_CHUNK_MAX_PAYLOAD_BYTES} && off >= this.userSlabOffset && off + len <= this.slabCapacityBytes) {
          wasmU8.set(new Uint8Array(buf, ${PCM_CHUNK_HEADER_BYTES}, len), this.slabByteBase + off);
          if (commit === 1) {
            let ok = false;
            if (typeof exp.dsp_commit_asset_direct === 'function') {
              ok = (exp.dsp_commit_asset_direct(hdr[9] >>> 0, hdr[10] >>> 0, hdr[11] >>> 0, hdr[12] >>> 0, hdr[13] >>> 0, hdr[14] >>> 0, hdr[15] & 0xffff) >>> 0) === 1;
            } else if (this.pendingInboxCount < ${AUDIO_WASM_INBOX_CAPACITY}) {
              const dst = this.inboxU32Base + (this.pendingInboxCount << 3);
              for (let w = 0; w < 8; w++) wasmU32[dst + w] = hdr[8 + w];
              this.pendingInboxCount++;
              ok = true;
            }
            hdr[${PCM_CHUNK_ACK_OFFSET_WORDS}] = ok ? ${PCM_CHUNK_ACK_OK} : ${PCM_CHUNK_ACK_REJECTED};
          }
        } else if (commit === 1) {
          hdr[${PCM_CHUNK_ACK_OFFSET_WORDS}] = ${PCM_CHUNK_ACK_REJECTED};
        }
      }
    } else {
      const hdr = new Uint32Array(buf, 0, 16);
      if (hdr[0] === ${PCM_CHUNK_TRANSFER_MAGIC} && hdr[3] === 1) {
        hdr[${PCM_CHUNK_ACK_OFFSET_WORDS}] = ${PCM_CHUNK_ACK_REJECTED};
      }
    }
    if (replyPort) replyPort.postMessage(buf, [buf]);
  }

  _run128() {
    const exp = this.exports, wasmU32 = this.wasmU32;
    let packetCount = this.pendingInboxCount;
    const modeBAvail = (this.modeBHead - this.modeBTail) >>> 0;
    if (modeBAvail > 0) {
      const roomB = ${AUDIO_WASM_INBOX_CAPACITY} - packetCount;
      const toReadB = modeBAvail > roomB ? roomB : modeBAvail;
      if (toReadB > 0) {
        const q = this.modeBQueue;
        let tailB = this.modeBTail >>> 0;
        let dst = this.inboxU32Base + (packetCount << 3);
        for (let p = 0; p < toReadB; p++) {
          const src = (tailB & ${MODE_B_QUEUE_MASK}) << 3;
          for (let w = 0; w < 8; w++) wasmU32[dst + w] = q[src + w];
          dst += 8;
          tailB = (tailB + 1) >>> 0;
        }
        this.modeBTail = tailB;
        packetCount += toReadB;
      }
    }
    const sabU32 = this.sabU32;
    if (sabU32 !== null) {
      const head = Atomics.load(sabU32, ${AUDIO_SPSC_U32_INDEX.head}) >>> 0;
      const tail = this.localTail >>> 0;
      const avail = (head - tail) >>> 0;
      const room = ${AUDIO_WASM_INBOX_CAPACITY} - packetCount;
      const toRead = avail > room ? room : avail;
      if (toRead > 0) {
        const isSuspended = (((Atomics.load(sabU32, ${AUDIO_SPSC_U32_INDEX.hostFlags}) >>> 0) & ${AUDIO_HOST_FLAG_SUSPENDED}) !== 0);
        let dst = this.inboxU32Base + (packetCount << 3);
        let copied = 0;
        if (!isSuspended) {
          for (let p = 0; p < toRead; p++) {
            const src = ${AUDIO_SPSC_U32_INDEX.slotsBase} + (((tail + p) & ${AUDIO_SPSC_MASK}) << 3);
            wasmU32[dst]     = sabU32[src];     wasmU32[dst + 1] = sabU32[src + 1];
            wasmU32[dst + 2] = sabU32[src + 2]; wasmU32[dst + 3] = sabU32[src + 3];
            wasmU32[dst + 4] = sabU32[src + 4]; wasmU32[dst + 5] = sabU32[src + 5];
            wasmU32[dst + 6] = sabU32[src + 6]; wasmU32[dst + 7] = sabU32[src + 7];
            dst += 8;
          }
          copied = toRead;
        } else {
          for (let p = 0; p < toRead; p++) {
            const src = ${AUDIO_SPSC_U32_INDEX.slotsBase} + (((tail + p) & ${AUDIO_SPSC_MASK}) << 3);
            const w0 = sabU32[src] >>> 0;
            const op = w0 & 0xff;
            if ((op === ${AudioOpcode.PlayVoice} && ((w0 >>> 14) & 1) === 0) || op === ${AudioOpcode.UpdateVoiceSpatial} || op === ${AudioOpcode.Nop}) continue;
            wasmU32[dst]     = w0;              wasmU32[dst + 1] = sabU32[src + 1];
            wasmU32[dst + 2] = sabU32[src + 2]; wasmU32[dst + 3] = sabU32[src + 3];
            wasmU32[dst + 4] = sabU32[src + 4]; wasmU32[dst + 5] = sabU32[src + 5];
            wasmU32[dst + 6] = sabU32[src + 6]; wasmU32[dst + 7] = sabU32[src + 7];
            dst += 8;
            copied++;
          }
        }
        const newTail = (tail + toRead) >>> 0;
        this.localTail = newTail;
        Atomics.store(sabU32, ${AUDIO_SPSC_U32_INDEX.tail}, newTail);
        packetCount += copied;
      }
    }
    this.pendingInboxCount = 0;
    let measuredUs = 1;
    let rawElapsedUs = 0;
    if (this.hasPerfNow) {
      const t0 = performance.now();
      exp.dsp_process_quantum(packetCount);
      rawElapsedUs = Math.max(0, (performance.now() - t0) * 1000);
      measuredUs = rawElapsedUs > 1 ? rawElapsedUs : 1;
    } else {
      const t0 = Date.now();
      exp.dsp_process_quantum(packetCount);
      const dtMs = Math.max(0, Date.now() - t0);
      rawElapsedUs = dtMs * 1000;
      this.emaQuantumMs = this.emaQuantumMs * (127 / 128) + Math.min(dtMs, 20) * (1 / 128);
      const estUs = this.emaQuantumMs * 1000;
      measuredUs = estUs > 1 ? estUs : 1;
    }
    if (this.warmupQuantaRemaining > 0) {
      this.warmupQuantaRemaining--;
    } else {
      const oldVal = this.recentUsRing[this.recentUsIdx];
      this.recentUsRing[this.recentUsIdx] = rawElapsedUs;
      this.recentUsSum += rawElapsedUs - oldVal;
      this.recentUsIdx = (this.recentUsIdx + 1) % ${QUANTUM_AVG_WINDOW};
      if (this.recentUsCount < ${QUANTUM_AVG_WINDOW}) this.recentUsCount++;
      const rollingAvgUs = this.recentUsSum / this.recentUsCount;
      const singleThreshUs = this.hasPerfNow
        ? Math.max(this.quantumBudgetUs, ${COARSE_TIMER_FLOOR_US})
        : Math.max(this.quantumBudgetUs * 2, ${DATE_NOW_STALL_FLOOR_US});
      if ((rawElapsedUs > singleThreshUs || (this.recentUsCount === ${QUANTUM_AVG_WINDOW} && rollingAvgUs > this.quantumBudgetUs)) && typeof exp.dsp_report_underrun === 'function') {
        exp.dsp_report_underrun(1);
      }
    }
    const qUsQ8 = Math.round(Math.max(0, measuredUs) * 256) >>> 0;
    this.lastQuantumUsQ8 = qUsQ8;
    const t = this.telemU32Base;
    wasmU32[t + 1] = qUsQ8;
    if (sabU32 !== null) {
      Atomics.store(sabU32, ${AUDIO_SPSC_U32_INDEX.activeVoices}, wasmU32[t]);
      Atomics.store(sabU32, ${AUDIO_SPSC_U32_INDEX.quantumUsQ8}, qUsQ8);
      Atomics.store(sabU32, ${AUDIO_SPSC_U32_INDEX.peakLBits}, wasmU32[t + 2]);
      Atomics.store(sabU32, ${AUDIO_SPSC_U32_INDEX.peakRBits}, wasmU32[t + 3]);
      Atomics.store(sabU32, ${AUDIO_SPSC_U32_INDEX.underrunCount}, wasmU32[t + 4]);
      Atomics.store(sabU32, ${AUDIO_SPSC_U32_INDEX.streamRefillMask}, wasmU32[t + 5]);
    }
  }

  process(_inputs, outputs) {
    const out0 = outputs[0];
    if (!out0 || out0.length === 0) return !this.shutdown;
    const chL = out0[0], chR = out0[1];
    if (!chL) return !this.shutdown;
    if (this.shutdown) {
      chL.fill(0);
      if (chR) chR.fill(0);
      return false;
    }
    if (this.exports === null || this.wasmU32 === null) {
      chL.fill(0);
      if (chR) chR.fill(0);
      return true;
    }
    const need = chL.length;
    if (need === 128 && this.remPos === 128) {
      this._run128();
      if (chR) {
        chL.set(this.outLView);
        chR.set(this.outRView);
      } else {
        for (let i = 0; i < 128; i++) chL[i] = 0.5 * (this.outLView[i] + this.outRView[i]);
      }
      return true;
    }
    let written = 0;
    while (written < need) {
      if (this.remPos < 128) {
        const n = Math.min(128 - this.remPos, need - written);
        if (chR) {
          for (let i = 0; i < n; i++) {
            chL[written + i] = this.remL[this.remPos + i];
            chR[written + i] = this.remR[this.remPos + i];
          }
        } else {
          for (let i = 0; i < n; i++) {
            chL[written + i] = 0.5 * (this.remL[this.remPos + i] + this.remR[this.remPos + i]);
          }
        }
        this.remPos += n;
        written += n;
      } else {
        this._run128();
        const rem = need - written;
        if (rem >= 128) {
          if (chR) {
            for (let i = 0; i < 128; i++) {
              chL[written + i] = this.outLView[i];
              chR[written + i] = this.outRView[i];
            }
          } else {
            for (let i = 0; i < 128; i++) {
              chL[written + i] = 0.5 * (this.outLView[i] + this.outRView[i]);
            }
          }
          written += 128;
        } else {
          if (chR) {
            for (let i = 0; i < rem; i++) {
              chL[written + i] = this.outLView[i];
              chR[written + i] = this.outRView[i];
            }
          } else {
            for (let i = 0; i < rem; i++) {
              chL[written + i] = 0.5 * (this.outLView[i] + this.outRView[i]);
            }
          }
          for (let i = rem; i < 128; i++) {
            this.remL[i] = this.outLView[i];
            this.remR[i] = this.outRView[i];
          }
          this.remPos = rem;
          written += rem;
        }
      }
    }
    return true;
  }
}
registerProcessor('${ENGINE_AUDIO_WORKLET_PROCESSOR_NAME}', EngineAudioDspProcessor);
`;

/**
 * @deprecated Incompatible with strict `worker-src 'self'` CSP; use `AUDIO_WORKLET_MODULE_URL`
 * (`worklet-entry.ts?worker&url`) instead.
 */
export function createAudioWorkletModuleBlobUrl(): string {
  const blob = new Blob([AUDIO_WORKLET_PROCESSOR_SOURCE], { type: 'application/javascript' });
  return URL.createObjectURL(blob);
}
