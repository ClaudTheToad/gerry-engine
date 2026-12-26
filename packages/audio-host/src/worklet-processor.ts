import {
  AUDIO_COMMAND_PACKET_U32_WORDS,
  AUDIO_SPSC_MAGIC,
  AUDIO_SPSC_MASK,
  AUDIO_SPSC_U32_INDEX,
  AUDIO_TRANSFER_BATCH_BYTE_OFFSETS,
  AUDIO_TRANSFER_BATCH_CAPACITY,
  AUDIO_TRANSFER_BATCH_TOTAL_BYTES,
  AUDIO_WASM_INBOX_CAPACITY,
} from '@3engine/abi';
import type { TransferableMessagePortLike } from './transports';
import { type AudioDspWasmExports, instantiateAudioDspSync } from './wasm-loader';
import { AUDIO_QUANTUM_FRAMES_CONST } from './worklet-constants';

export const PCM_CHUNK_TRANSFER_MAGIC = 0x5043_4d31 as const; // "PCM1"
export const PCM_CHUNK_HEADER_BYTES = 64 as const;
export const PCM_CHUNK_MAX_PAYLOAD_BYTES = 65_536 as const;
export const PCM_CHUNK_TOTAL_BYTES = 65_600 as const; // 64 + 65,536

export interface WorkletInitMessage {
  type: 'INIT_DSP';
  dspModule?: WebAssembly.Module;
  wasmBytes?: ArrayBuffer;
  ringSab?: SharedArrayBuffer | null;
  sampleRate: number;
  assetPort?: TransferableMessagePortLike;
}

export interface WorkletDspReadyMessage {
  type: 'DSP_READY';
  userSlabOffset: number;
  slabCapacityBytes: number;
}

/**
 * Zero-GC AudioWorklet DSP Execution Core (`EngineAudioWorkletKernel`).
 *
 * - Runs identically inside browser `AudioWorkletProcessor` (`worklet-entry.ts`) AND Node/Vitest benchmarks.
 * - Caches `sabU32`, `wasmU32`, `wasmU8`, `outLView`, and `outRView` ONCE at `init()`.
 * - Never calls `.subarray()`, never allocates closures or objects inside `processQuantum()`.
 * - Supports arbitrary Web Audio 1.1 `renderSizeHint` block lengths (`64`, `128`, `256`, `512`, etc.)
 *   via a pre-allocated 128-frame carry buffer with a zero-copy fast path for standard `128`-frame quanta.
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

  private inboxU32Base = 0;
  private telemU32Base = 0;
  private slabByteBase = 0;
  private slabCapacityBytes = 0;
  private userSlabOffset = 0;
  private sampleRateHz = 48_000;
  private quantumBudgetUs = (AUDIO_QUANTUM_FRAMES_CONST / 48_000) * 1_000_000;

  private localTail = 0;
  private pendingInboxCount = 0;
  private lastQuantumUsQ8 = 0;

  private controlPort: TransferableMessagePortLike | null = null;
  private assetPort: TransferableMessagePortLike | null = null;

  public get minUserSlabOffset(): number {
    return this.userSlabOffset;
  }

  public initFromModule(
    dspModule: WebAssembly.Module,
    sampleRate: number,
    ringSab: SharedArrayBuffer | null = null,
  ): AudioDspWasmExports {
    const exp = instantiateAudioDspSync(dspModule);
    const sr = Number.isFinite(sampleRate) && sampleRate > 0 ? sampleRate : 48_000;
    exp.dsp_init(sr);

    const memBuf = exp.memory.buffer;
    this.exports = exp;
    this.sampleRateHz = sr;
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

    if (ringSab) {
      this.sabU32 = new Uint32Array(ringSab);
      this.localTail = Atomics.load(this.sabU32, AUDIO_SPSC_U32_INDEX.tail) >>> 0;
    } else {
      this.sabU32 = null;
      this.localTail = 0;
    }
    this.pendingInboxCount = 0;
    this.lastQuantumUsQ8 = 0;
    return exp;
  }

  public attachControlPort(port: TransferableMessagePortLike): void {
    this.controlPort = port;
    const onMsg = (data: unknown): void => this.handleControlMessage(data);
    if (typeof port.on === 'function') {
      port.on('message', onMsg);
    } else {
      port.onmessage = (ev: { data: unknown }) => onMsg(ev.data);
    }
  }

  public attachAssetPort(port: TransferableMessagePortLike): void {
    this.assetPort = port;
    const onMsg = (data: unknown): void => this.handleAssetChunkMessage(data);
    if (typeof port.on === 'function') {
      port.on('message', onMsg);
    } else {
      port.onmessage = (ev: { data: unknown }) => onMsg(ev.data);
    }
  }

  /**
   * Handles initialization, Mode B `4,160 B` Transferable command batches, and `65,600 B` PCM pages.
   * Executes strictly BETWEEN `process()` quanta on the worklet message loop.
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
      const msg = data as WorkletInitMessage;
      if (msg.type === 'INIT_DSP') {
        const mod =
          msg.dspModule ??
          (msg.wasmBytes ? new WebAssembly.Module(msg.wasmBytes) : undefined);
        if (!mod) {
          throw new Error('INIT_DSP requires either WebAssembly.Module or wasmBytes ArrayBuffer');
        }
        this.initFromModule(mod, msg.sampleRate, msg.ringSab ?? null);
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
        const room = AUDIO_WASM_INBOX_CAPACITY - this.pendingInboxCount;
        const toCopy = count < room ? count : room;
        if (toCopy > 0) {
          const srcBase = AUDIO_TRANSFER_BATCH_BYTE_OFFSETS.packets >>> 2;
          const dstBase =
            this.inboxU32Base + this.pendingInboxCount * AUDIO_COMMAND_PACKET_U32_WORDS;
          const totalWords = toCopy * AUDIO_COMMAND_PACKET_U32_WORDS;
          for (let w = 0; w < totalWords; w++) {
            wasmU32[dstBase + w] = batchU32[srcBase + w]!;
          }
          this.pendingInboxCount += toCopy;
        }
        if (count > toCopy) {
          this.exports?.dsp_report_underrun?.(count - toCopy);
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
            if (typeof exp.dsp_commit_asset_direct === 'function') {
              // Packet words 8..15 mirror `AudioCommandPacket` + `AudioAssetCommitPayload` layout:
              // hdrU32[9] = assetId, [10] = slabByteOffset, [11] = sampleFrames,
              // [12] = loopStartFrame, [13] = loopEndFrame, [14] = sampleRateHz, [15] = enc & 0xFFFF
              exp.dsp_commit_asset_direct(
                hdrU32[9]! >>> 0,
                hdrU32[10]! >>> 0,
                hdrU32[11]! >>> 0,
                hdrU32[12]! >>> 0,
                hdrU32[13]! >>> 0,
                hdrU32[14]! >>> 0,
                hdrU32[15]! & 0xffff,
              );
            } else if (this.pendingInboxCount < AUDIO_WASM_INBOX_CAPACITY) {
              const dstWord =
                this.inboxU32Base + this.pendingInboxCount * AUDIO_COMMAND_PACKET_U32_WORDS;
              for (let w = 0; w < 8; w++) {
                wasmU32[dstWord + w] = hdrU32[8 + w]!;
              }
              this.pendingInboxCount++;
            }
          }
        }
      }
    }

    if (replyPort !== null) {
      replyPort.postMessage(buf, [buf]);
    }
  }

  /** Executes exactly one 128-sample Wasm DSP quantum and publishes SAB telemetry. */
  private runSingleQuantum128(elapsedQuantumUs: number): void {
    const exp = this.exports!;
    const wasmU32 = this.wasmU32!;
    let packetCount = this.pendingInboxCount;
    const sabU32 = this.sabU32;

    if (sabU32 !== null) {
      const head = Atomics.load(sabU32, AUDIO_SPSC_U32_INDEX.head) >>> 0;
      const tail = this.localTail >>> 0;
      const avail = (head - tail) >>> 0;
      const room = AUDIO_WASM_INBOX_CAPACITY - packetCount;
      const toRead = avail > room ? room : avail;
      if (avail > room) {
        exp.dsp_report_underrun?.(1);
      }

      if (toRead > 0) {
        let dst = this.inboxU32Base + (packetCount << 3);
        const slotsBase = AUDIO_SPSC_U32_INDEX.slotsBase;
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
        const newTail = (tail + toRead) >>> 0;
        this.localTail = newTail;
        Atomics.store(sabU32, AUDIO_SPSC_U32_INDEX.tail, newTail);
        packetCount += toRead;
      }
    }

    this.pendingInboxCount = 0;
    exp.dsp_process_quantum(packetCount);

    if (elapsedQuantumUs > this.quantumBudgetUs) {
      exp.dsp_report_underrun?.(1);
    }

    const qUsQ8 = Math.round(Math.max(0, elapsedQuantumUs) * 256) >>> 0;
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
   * Handles both standard `128`-frame blocks (zero-copy fast path) and arbitrary Web Audio 1.1
   * `renderSizeHint` block sizes (`64`, `256`, `512`, etc.) cleanly without `RangeError`.
   */
  public processQuantum(
    outChannelL: Float32Array,
    outChannelR?: Float32Array,
    elapsedQuantumUs = 0,
  ): boolean {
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
      this.runSingleQuantum128(elapsedQuantumUs);
      outChannelL.set(outL);
      if (outChannelR) {
        outChannelR.set(outR);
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
        for (let i = 0; i < n; i++) {
          outChannelL[written + i] = remL[srcOff + i]!;
        }
        if (outChannelR) {
          for (let i = 0; i < n; i++) {
            outChannelR[written + i] = remR[srcOff + i]!;
          }
        }
        this.remPos += n;
        written += n;
        continue;
      }

      this.runSingleQuantum128(elapsedQuantumUs);
      const remaining = framesNeeded - written;
      if (remaining >= AUDIO_QUANTUM_FRAMES_CONST) {
        for (let i = 0; i < AUDIO_QUANTUM_FRAMES_CONST; i++) {
          outChannelL[written + i] = outL[i]!;
        }
        if (outChannelR) {
          for (let i = 0; i < AUDIO_QUANTUM_FRAMES_CONST; i++) {
            outChannelR[written + i] = outR[i]!;
          }
        }
        written += AUDIO_QUANTUM_FRAMES_CONST;
      } else {
        for (let i = 0; i < remaining; i++) {
          outChannelL[written + i] = outL[i]!;
        }
        if (outChannelR) {
          for (let i = 0; i < remaining; i++) {
            outChannelR[written + i] = outR[i]!;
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

export const ENGINE_AUDIO_WORKLET_PROCESSOR_NAME = 'engine-audio-dsp-processor' as const;

/**
 * Legacy inline JS worklet source retained only for backward compatibility when callers cannot
 * load the CSP-safe Vite 8 bundled ES module (`worklet-entry.ts?worker&url` / `AUDIO_WORKLET_MODULE_URL`).
 * Uses ZERO `TextDecoder`, ZERO `fetch`, and ZERO `.subarray()` inside `process()`.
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
    this.inboxU32Base = 0;
    this.telemU32Base = 0;
    this.slabByteBase = 0;
    this.slabCapacityBytes = 0;
    this.userSlabOffset = 0;
    this.localTail = 0;
    this.pendingInboxCount = 0;
    this.lastQuantumUsQ8 = 30720;
    this.emaQuantumMs = 0.12;
    this.hasPerfNow = typeof performance !== 'undefined' && typeof performance.now === 'function';
    this.assetPort = null;
    this.port.onmessage = (ev) => this._onControl(ev.data);
  }

  _onControl(data) {
    if (data instanceof ArrayBuffer) {
      if (data.byteLength === 4160) { this._ingestBatch(data); return; }
      if (data.byteLength === 65600) { this._ingestPcm(data, this.port); return; }
    }
    if (data && data.type === 'INIT_DSP') {
      const mod = data.dspModule || (data.wasmBytes ? new WebAssembly.Module(data.wasmBytes) : null);
      if (!mod) return;
      const inst = new WebAssembly.Instance(mod, {});
      const exp = inst.exports;
      exp.dsp_init(data.sampleRate || sampleRate);
      const buf = exp.memory.buffer;
      this.exports = exp;
      this.wasmU32 = new Uint32Array(buf);
      this.wasmU8 = new Uint8Array(buf);
      this.inboxU32Base = exp.dsp_inbox_ptr() >>> 2;
      this.telemU32Base = exp.dsp_telemetry_ptr() >>> 2;
      this.slabByteBase = exp.dsp_slab_ptr() >>> 0;
      this.slabCapacityBytes = exp.dsp_slab_capacity_bytes() >>> 0;
      this.userSlabOffset = exp.dsp_user_slab_offset() >>> 0;
      this.outLView = new Float32Array(buf, exp.dsp_out_l_ptr(), 128);
      this.outRView = new Float32Array(buf, exp.dsp_out_r_ptr(), 128);
      this.remPos = 128;
      if (data.ringSab) {
        this.sabU32 = new Uint32Array(data.ringSab);
        this.localTail = Atomics.load(this.sabU32, 16) >>> 0;
      }
      if (data.assetPort) {
        this.assetPort = data.assetPort;
        this.assetPort.onmessage = (e) => {
          if (e.data instanceof ArrayBuffer && e.data.byteLength === 65600) {
            this._ingestPcm(e.data, this.assetPort);
          }
        };
      }
      this.port.postMessage({ type: 'DSP_READY', userSlabOffset: this.userSlabOffset, slabCapacityBytes: this.slabCapacityBytes });
    }
  }

  _ingestBatch(buf) {
    const wasmU32 = this.wasmU32;
    if (wasmU32 !== null) {
      const b = new Uint32Array(buf);
      if (b[1] === 0x41554431) {
        const rawCount = b[0] >>> 0;
        const count = rawCount > 128 ? 128 : rawCount;
        const room = 256 - this.pendingInboxCount;
        const n = count < room ? count : room;
        if (n > 0) {
          const dst = this.inboxU32Base + (this.pendingInboxCount << 3);
          const words = n << 3;
          for (let w = 0; w < words; w++) wasmU32[dst + w] = b[16 + w];
          this.pendingInboxCount += n;
        }
        if (count > n && this.exports && typeof this.exports.dsp_report_underrun === 'function') {
          this.exports.dsp_report_underrun(count - n);
        }
        const t = this.telemU32Base;
        b[4] = wasmU32[t];
        b[5] = this.lastQuantumUsQ8;
        b[6] = wasmU32[t + 2];
        b[7] = wasmU32[t + 3];
        b[8] = wasmU32[t + 4];
        b[9] = wasmU32[t + 5];
      }
    }
    this.port.postMessage(buf, [buf]);
  }

  _ingestPcm(buf, replyPort) {
    const wasmU8 = this.wasmU8, wasmU32 = this.wasmU32, exp = this.exports;
    if (wasmU8 !== null && wasmU32 !== null && exp !== null) {
      const hdr = new Uint32Array(buf, 0, 16);
      if (hdr[0] === 0x50434d31) {
        const off = hdr[1] >>> 0, len = hdr[2] >>> 0, commit = hdr[3] >>> 0;
        if (len <= 65536 && off >= this.userSlabOffset && off + len <= this.slabCapacityBytes) {
          wasmU8.set(new Uint8Array(buf, 64, len), this.slabByteBase + off);
          if (commit === 1) {
            if (typeof exp.dsp_commit_asset_direct === 'function') {
              exp.dsp_commit_asset_direct(hdr[9] >>> 0, hdr[10] >>> 0, hdr[11] >>> 0, hdr[12] >>> 0, hdr[13] >>> 0, hdr[14] >>> 0, hdr[15] & 0xffff);
            } else if (this.pendingInboxCount < 256) {
              const dst = this.inboxU32Base + (this.pendingInboxCount << 3);
              for (let w = 0; w < 8; w++) wasmU32[dst + w] = hdr[8 + w];
              this.pendingInboxCount++;
            }
          }
        }
      }
    }
    if (replyPort) replyPort.postMessage(buf, [buf]);
  }

  _run128() {
    const exp = this.exports, wasmU32 = this.wasmU32;
    let packetCount = this.pendingInboxCount;
    const sabU32 = this.sabU32;
    if (sabU32 !== null) {
      const head = Atomics.load(sabU32, 0) >>> 0;
      const tail = this.localTail >>> 0;
      const avail = (head - tail) >>> 0;
      const room = 256 - packetCount;
      const toRead = avail > room ? room : avail;
      if (avail > room && typeof exp.dsp_report_underrun === 'function') exp.dsp_report_underrun(1);
      if (toRead > 0) {
        let dst = this.inboxU32Base + (packetCount << 3);
        for (let p = 0; p < toRead; p++) {
          const src = 64 + (((tail + p) & 2047) << 3);
          wasmU32[dst]     = sabU32[src];     wasmU32[dst + 1] = sabU32[src + 1];
          wasmU32[dst + 2] = sabU32[src + 2]; wasmU32[dst + 3] = sabU32[src + 3];
          wasmU32[dst + 4] = sabU32[src + 4]; wasmU32[dst + 5] = sabU32[src + 5];
          wasmU32[dst + 6] = sabU32[src + 6]; wasmU32[dst + 7] = sabU32[src + 7];
          dst += 8;
        }
        const newTail = (tail + toRead) >>> 0;
        this.localTail = newTail;
        Atomics.store(sabU32, 16, newTail);
        packetCount += toRead;
      }
    }
    this.pendingInboxCount = 0;
    let qUsQ8 = this.lastQuantumUsQ8;
    if (this.hasPerfNow) {
      const t0 = performance.now();
      exp.dsp_process_quantum(packetCount);
      const us = (performance.now() - t0) * 1000;
      qUsQ8 = Math.max(256, Math.round(us * 256)) >>> 0;
    } else {
      const t0 = Date.now();
      exp.dsp_process_quantum(packetCount);
      const dtMs = Math.max(0, Date.now() - t0);
      this.emaQuantumMs = this.emaQuantumMs * (127 / 128) + Math.min(dtMs, 2) * (1 / 128);
      qUsQ8 = Math.max(256, Math.round(this.emaQuantumMs * 1000 * 256)) >>> 0;
    }
    this.lastQuantumUsQ8 = qUsQ8;
    const t = this.telemU32Base;
    wasmU32[t + 1] = qUsQ8;
    if (sabU32 !== null) {
      Atomics.store(sabU32, 32, wasmU32[t]);
      Atomics.store(sabU32, 33, qUsQ8);
      Atomics.store(sabU32, 34, wasmU32[t + 2]);
      Atomics.store(sabU32, 35, wasmU32[t + 3]);
      Atomics.store(sabU32, 36, wasmU32[t + 4]);
      Atomics.store(sabU32, 37, wasmU32[t + 5]);
    }
  }

  process(_inputs, outputs) {
    const out0 = outputs[0];
    if (!out0 || out0.length === 0) return true;
    const chL = out0[0], chR = out0[1];
    if (this.exports === null || this.wasmU32 === null) {
      if (chL) chL.fill(0);
      if (chR) chR.fill(0);
      return true;
    }
    const need = chL.length;
    if (need === 128 && this.remPos === 128) {
      this._run128();
      chL.set(this.outLView);
      if (chR) chR.set(this.outRView);
      return true;
    }
    let written = 0;
    while (written < need) {
      if (this.remPos < 128) {
        const n = Math.min(128 - this.remPos, need - written);
        for (let i = 0; i < n; i++) {
          chL[written + i] = this.remL[this.remPos + i];
          if (chR) chR[written + i] = this.remR[this.remPos + i];
        }
        this.remPos += n;
        written += n;
      } else {
        this._run128();
        const rem = need - written;
        if (rem >= 128) {
          for (let i = 0; i < 128; i++) {
            chL[written + i] = this.outLView[i];
            if (chR) chR[written + i] = this.outRView[i];
          }
          written += 128;
        } else {
          for (let i = 0; i < rem; i++) {
            chL[written + i] = this.outLView[i];
            if (chR) chR[written + i] = this.outRView[i];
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

export function createAudioWorkletModuleBlobUrl(): string {
  const blob = new Blob([AUDIO_WORKLET_PROCESSOR_SOURCE], { type: 'application/javascript' });
  return URL.createObjectURL(blob);
}
