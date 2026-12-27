import type { TransferableMessagePortLike } from './transports';
import {
  ENGINE_AUDIO_WORKLET_PROCESSOR_NAME,
  EngineAudioWorkletKernel,
  type WorkletInitMessage,
} from './worklet-processor';

// Ambient AudioWorkletGlobalScope declarations (kept file-local so DOM lib compiles cleanly).
declare class AudioWorkletProcessor {
  readonly port: MessagePort;
  constructor();
}
declare function registerProcessor(
  name: string,
  processorCtor: new () => AudioWorkletProcessor & {
    process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean;
  },
): void;
declare const sampleRate: number;

/**
 * Vite 8 Bundled CSP-Safe `AudioWorkletProcessor` Entry (`worklet-entry.ts`).
 *
 * - Loaded via `import workletModuleUrl from './worklet-entry.ts?worker&url'` (zero `blob:` URLs,
 *   full strict CSP `script-src 'self'` / `'strict-dynamic'` compliance).
 * - Shares `EngineAudioWorkletKernel` and `@gerry-engine/abi` directly — zero duplicated ABI magic offsets!
 * - Zero JS heap allocations inside `process()`; supports arbitrary Web Audio 1.1 `renderSizeHint`
 *   with accurate per-128-frame internal timing, mono downmix, and clean `SHUTDOWN` termination.
 */
class EngineAudioDspWorkletProcessor extends AudioWorkletProcessor {
  private readonly kernel = new EngineAudioWorkletKernel();

  public constructor() {
    super();
    const controlPort = this.port as unknown as TransferableMessagePortLike;
    this.kernel.attachControlPort(controlPort);
    // Override onmessage wrapper to prefer authoritative AudioWorkletGlobalScope `sampleRate`
    // over caller-supplied `msg.sampleRate` (avoiding sample-rate mismatch on OS/hardware fallback).
    this.port.onmessage = (ev: MessageEvent<unknown>) => {
      const data = ev.data;
      if (
        typeof data === 'object' &&
        data !== null &&
        'type' in data &&
        (data as WorkletInitMessage).type === 'INIT_DSP'
      ) {
        const msg = data as WorkletInitMessage;
        const authoritativeSr =
          typeof sampleRate === 'number' && Number.isFinite(sampleRate) && sampleRate > 0
            ? sampleRate
            : Number.isFinite(msg.sampleRate) && msg.sampleRate > 0
              ? msg.sampleRate
              : 48_000;
        this.kernel.handleControlMessage({ ...msg, sampleRate: authoritativeSr });
        return;
      }
      this.kernel.handleControlMessage(data);
    };
  }

  public process(_inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
    const out0 = outputs[0];
    if (!out0 || out0.length === 0) return !this.kernel.isShutdown;
    const chL = out0[0];
    const chR = out0[1];
    if (!chL) return !this.kernel.isShutdown;
    return this.kernel.processQuantum(chL, chR);
  }
}

if (typeof registerProcessor === 'function') {
  registerProcessor(ENGINE_AUDIO_WORKLET_PROCESSOR_NAME, EngineAudioDspWorkletProcessor);
}
