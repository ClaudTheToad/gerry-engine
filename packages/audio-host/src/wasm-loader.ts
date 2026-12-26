import {
  AUDIO_WASM_MEMORY_BYTES,
  AUDIO_WASM_MEMORY_PAGES,
} from '@3engine/abi';

export interface AudioDspWasmExports {
  readonly memory: WebAssembly.Memory;
  dsp_init(sampleRateHz: number): void;
  dsp_inbox_ptr(): number;
  dsp_telemetry_ptr(): number;
  dsp_out_l_ptr(): number;
  dsp_out_r_ptr(): number;
  dsp_slab_ptr(): number;
  dsp_slab_capacity_bytes(): number;
  dsp_user_slab_offset(): number;
  dsp_active_voice_count(): number;
  dsp_process_quantum(packetCount: number): void;
  dsp_commit_asset_direct?(
    assetId: number,
    slabByteOffset: number,
    sampleFrames: number,
    loopStartFrame: number,
    loopEndFrame: number,
    sampleRateHz: number,
    encodingAndChannels: number,
  ): number;
  dsp_report_underrun?(delta: number): void;
}

export type AudioDspWasmSource = string | URL | Response | Promise<Response> | BufferSource;

export interface CompiledAudioDspSource {
  readonly module: WebAssembly.Module;
  /**
   * Returns a fresh transferable `ArrayBuffer` copy of the Wasm bytes without issuing
   * a second network `fetch()` or double-consuming a caller-supplied `Response`.
   */
  getTransferableBytes(): Promise<ArrayBuffer>;
  /** Releases any unread `Response` clone held solely for `DataCloneError` fallback. */
  release(): void;
}

function copyBufferSourceToArrayBuffer(source: BufferSource): ArrayBuffer {
  if (source instanceof ArrayBuffer) {
    return source.slice(0);
  }
  if (ArrayBuffer.isView(source)) {
    const copy = new Uint8Array(source.byteLength);
    copy.set(new Uint8Array(source.buffer, source.byteOffset, source.byteLength));
    return copy.buffer;
  }
  throw new TypeError('Unsupported AudioDspWasmSource');
}

/**
 * Extracts raw `ArrayBuffer` bytes from any `AudioDspWasmSource` (always returning a fresh
 * transferable copy safe for Safari / WebKit `DataCloneError` fallback when `WebAssembly.Module`
 * cannot be structured-cloned across `AudioWorkletNode.port`).
 */
export async function fetchAudioDspWasmBytes(source: AudioDspWasmSource): Promise<ArrayBuffer> {
  if (typeof source === 'string' || source instanceof URL) {
    const resp = await fetch(source.toString());
    if (!resp.ok) {
      throw new Error(`Failed to fetch audio DSP Wasm ${source.toString()}: HTTP ${resp.status}`);
    }
    return resp.arrayBuffer();
  }

  if (
    (typeof Response !== 'undefined' && source instanceof Response) ||
    typeof (source as Promise<Response>).then === 'function'
  ) {
    const resolved = await (source as Response | Promise<Response>);
    if (!resolved.ok) {
      throw new Error(`Failed to load audio DSP Wasm Response: HTTP ${resolved.status}`);
    }
    return typeof resolved.clone === 'function'
      ? resolved.clone().arrayBuffer()
      : resolved.arrayBuffer();
  }

  return copyBufferSourceToArrayBuffer(source as BufferSource);
}

/**
 * Single-fetch Wasm compiler that preserves fallback transferable bytes without issuing a
 * duplicate network `fetch()` if `AudioWorkletNode.port.postMessage(module)` throws
 * `DataCloneError` on Safari / embedded WebViews.
 */
export async function compileAudioDspModuleWithBytes(
  source: AudioDspWasmSource,
): Promise<CompiledAudioDspSource> {
  if (typeof source === 'string' || source instanceof URL) {
    const resp = await fetch(source.toString());
    if (!resp.ok) {
      throw new Error(`Failed to fetch audio DSP Wasm ${source.toString()}: HTTP ${resp.status}`);
    }
    if (typeof WebAssembly.compileStreaming === 'function' && typeof resp.clone === 'function') {
      try {
        const mod = await WebAssembly.compileStreaming(resp.clone());
        let backupResp: Response | null = resp;
        let cachedBytes: ArrayBuffer | null = null;
        return {
          module: mod,
          async getTransferableBytes(): Promise<ArrayBuffer> {
            if (cachedBytes !== null) {
              return cachedBytes.slice(0);
            }
            if (backupResp !== null) {
              const target = backupResp;
              backupResp = null;
              cachedBytes = await target.arrayBuffer();
              return cachedBytes.slice(0);
            }
            throw new Error('Wasm fallback bytes were already released');
          },
          release(): void {
            if (backupResp !== null) {
              const target = backupResp;
              backupResp = null;
              void target.body?.cancel?.().catch(() => {});
            }
            cachedBytes = null;
          },
        };
      } catch {
        // Fallback when dev server serves `.wasm` without `application/wasm` MIME header
      }
    }
    let bytes: ArrayBuffer | null = await resp.arrayBuffer();
    const mod = await WebAssembly.compile(bytes);
    return {
      module: mod,
      async getTransferableBytes(): Promise<ArrayBuffer> {
        if (bytes === null) {
          throw new Error('Wasm fallback bytes were already released');
        }
        return bytes.slice(0);
      },
      release(): void {
        bytes = null;
      },
    };
  }

  if (
    (typeof Response !== 'undefined' && source instanceof Response) ||
    typeof (source as Promise<Response>).then === 'function'
  ) {
    const resolved = await (source as Response | Promise<Response>);
    if (!resolved.ok) {
      throw new Error(`Failed to load audio DSP Wasm Response: HTTP ${resolved.status}`);
    }
    if (
      typeof WebAssembly.compileStreaming === 'function' &&
      typeof resolved.clone === 'function'
    ) {
      try {
        const mod = await WebAssembly.compileStreaming(resolved.clone());
        let cachedBytes: ArrayBuffer | null = null;
        return {
          module: mod,
          async getTransferableBytes(): Promise<ArrayBuffer> {
            if (cachedBytes !== null) {
              return cachedBytes.slice(0);
            }
            cachedBytes = await resolved.clone().arrayBuffer();
            return cachedBytes.slice(0);
          },
          release(): void {
            cachedBytes = null;
          },
        };
      } catch {
        // Always consume a clone so caller's Response remains readable for Safari fallback!
      }
    }
    let bytes: ArrayBuffer | null =
      typeof resolved.clone === 'function'
        ? await resolved.clone().arrayBuffer()
        : await resolved.arrayBuffer();
    const mod = await WebAssembly.compile(bytes);
    return {
      module: mod,
      async getTransferableBytes(): Promise<ArrayBuffer> {
        if (bytes === null) {
          throw new Error('Wasm fallback bytes were already released');
        }
        return bytes.slice(0);
      },
      release(): void {
        bytes = null;
      },
    };
  }

  const mod = await WebAssembly.compile(source as BufferSource);
  return {
    module: mod,
    async getTransferableBytes(): Promise<ArrayBuffer> {
      return copyBufferSourceToArrayBuffer(source as BufferSource);
    },
    release(): void {},
  };
}

/**
 * Compiles `engine_audio_dsp.wasm` off the real-time audio thread (`Main` or `Worker`)
 * into a structured-cloneable `WebAssembly.Module` ready for `workletNode.port.postMessage`.
 *
 * Uses `WebAssembly.compileStreaming` for URLs/`Response`s and always consumes clones of caller
 * `Response` objects so a subsequent Safari `DataCloneError` fallback (`fetchAudioDspWasmBytes`)
 * never fails with `Response body is already used`.
 */
export async function compileAudioDspModule(
  source: AudioDspWasmSource,
): Promise<WebAssembly.Module> {
  const compiled = await compileAudioDspModuleWithBytes(source);
  compiled.release();
  return compiled.module;
}

/**
 * Synchronously instantiates the `#![no_std]` raw C-ABI `engine_audio_dsp.wasm` module
 * with `{}` zero imports (`0` `wasm-bindgen` glue, `0` `TextDecoder` / `fetch` globals required)
 * and verifies the fixed `64.0 MiB` (`1,024` pages) linear memory and 64B-aligned ABI pointers.
 */
export function instantiateAudioDspSync(
  dspModule: WebAssembly.Module,
): AudioDspWasmExports {
  const instance = new WebAssembly.Instance(dspModule, {});
  const exports = instance.exports as unknown as AudioDspWasmExports;

  if (!exports.memory || exports.memory.buffer.byteLength !== AUDIO_WASM_MEMORY_BYTES) {
    throw new Error(
      `Invalid engine_audio_dsp.wasm memory size: expected ${AUDIO_WASM_MEMORY_BYTES} B (${AUDIO_WASM_MEMORY_PAGES} pages), got ${exports.memory?.buffer.byteLength ?? 0} B`,
    );
  }
  if (
    typeof exports.dsp_init !== 'function' ||
    typeof exports.dsp_process_quantum !== 'function' ||
    typeof exports.dsp_inbox_ptr !== 'function' ||
    typeof exports.dsp_telemetry_ptr !== 'function' ||
    typeof exports.dsp_out_l_ptr !== 'function' ||
    typeof exports.dsp_out_r_ptr !== 'function' ||
    typeof exports.dsp_slab_ptr !== 'function' ||
    typeof exports.dsp_slab_capacity_bytes !== 'function' ||
    typeof exports.dsp_user_slab_offset !== 'function'
  ) {
    throw new Error('Missing mandatory C-ABI exports on engine_audio_dsp.wasm');
  }

  const slabPtr = exports.dsp_slab_ptr() >>> 0;
  const slabCap = exports.dsp_slab_capacity_bytes() >>> 0;
  if (
    exports.dsp_inbox_ptr() % 32 !== 0 ||
    exports.dsp_telemetry_ptr() % 64 !== 0 ||
    exports.dsp_out_l_ptr() % 64 !== 0 ||
    exports.dsp_out_r_ptr() % 64 !== 0 ||
    slabPtr % 64 !== 0
  ) {
    throw new Error('Unaligned static buffer pointer in engine_audio_dsp.wasm');
  }
  if (slabCap === 0 || slabPtr + slabCap > AUDIO_WASM_MEMORY_BYTES) {
    throw new Error(
      `Invalid sample slab bounds in engine_audio_dsp.wasm: [${slabPtr}..${slabPtr + slabCap}) exceeds ${AUDIO_WASM_MEMORY_BYTES} B`,
    );
  }

  return exports;
}
