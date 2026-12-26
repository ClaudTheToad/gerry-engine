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
    return resolved.clone().arrayBuffer();
  }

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
 * Compiles `engine_audio_dsp.wasm` off the real-time audio thread (`Main` or `Worker`)
 * into a structured-cloneable `WebAssembly.Module` ready for `workletNode.port.postMessage`.
 *
 * Uses `WebAssembly.compileStreaming` for URLs/`Response`s and `WebAssembly.compile` for raw bytes.
 */
export async function compileAudioDspModule(
  source: AudioDspWasmSource,
): Promise<WebAssembly.Module> {
  if (typeof source === 'string' || source instanceof URL) {
    const respPromise = fetch(source.toString());
    if (typeof WebAssembly.compileStreaming === 'function') {
      try {
        return await WebAssembly.compileStreaming(respPromise.then((r) => r.clone()));
      } catch {
        // Fallback when dev server serves `.wasm` without `application/wasm` MIME header
        const resp = await respPromise;
        if (!resp.ok) {
          throw new Error(
            `Failed to fetch audio DSP Wasm ${source.toString()}: HTTP ${resp.status}`,
          );
        }
        return WebAssembly.compile(await resp.arrayBuffer());
      }
    }
    const resp = await respPromise;
    if (!resp.ok) {
      throw new Error(`Failed to fetch audio DSP Wasm ${source.toString()}: HTTP ${resp.status}`);
    }
    return WebAssembly.compile(await resp.arrayBuffer());
  }

  if (
    (typeof Response !== 'undefined' && source instanceof Response) ||
    typeof (source as Promise<Response>).then === 'function'
  ) {
    const resolved = await (source as Response | Promise<Response>);
    if (typeof WebAssembly.compileStreaming === 'function') {
      try {
        return await WebAssembly.compileStreaming(resolved.clone());
      } catch {
        return WebAssembly.compile(await resolved.arrayBuffer());
      }
    }
    return WebAssembly.compile(await resolved.arrayBuffer());
  }

  return WebAssembly.compile(source as BufferSource);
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
    typeof exports.dsp_out_r_ptr !== 'function'
  ) {
    throw new Error('Missing mandatory C-ABI exports on engine_audio_dsp.wasm');
  }

  if (
    exports.dsp_inbox_ptr() % 32 !== 0 ||
    exports.dsp_telemetry_ptr() % 64 !== 0 ||
    exports.dsp_out_l_ptr() % 64 !== 0 ||
    exports.dsp_out_r_ptr() % 64 !== 0
  ) {
    throw new Error('Unaligned static buffer pointer in engine_audio_dsp.wasm');
  }

  return exports;
}
