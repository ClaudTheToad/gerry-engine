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
 * - Shares `EngineAudioWorkletKernel` and `@3engine/abi` directly — zero duplicated ABI magic offsets!
 * - Zero JS heap allocations inside `process()` (supports arbitrary Web Audio 1.1 `renderSizeHint`).
 */
class EngineAudioDspWorkletProcessor extends AudioWorkletProcessor {
  private readonly kernel = new EngineAudioWorkletKernel();
  private readonly hasPerfNow =
    typeof performance !== 'undefined' && typeof performance.now === 'function';
  private emaQuantumMs = 0.12;
  private lastMeasuredUs = 120;

  public constructor() {
    super();
    const controlPort = this.port as unknown as TransferableMessagePortLike;
    this.kernel.attachControlPort(controlPort);
    // Override onmessage wrapper to inject authoritative AudioWorkletGlobalScope `sampleRate` fallback
    this.port.onmessage = (ev: MessageEvent<unknown>) => {
      const data = ev.data;
      if (
        typeof data === 'object' &&
        data !== null &&
        'type' in data &&
        (data as WorkletInitMessage).type === 'INIT_DSP'
      ) {
        const msg = data as WorkletInitMessage;
        if (!msg.sampleRate && typeof sampleRate === 'number') {
          msg.sampleRate = sampleRate;
        }
      }
      this.kernel.handleControlMessage(data);
    };
  }

  public process(_inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
    const out0 = outputs[0];
    if (!out0 || out0.length === 0) return true;
    const chL = out0[0];
    const chR = out0[1];
    if (!chL) return true;

    if (this.hasPerfNow) {
      const t0 = performance.now();
      this.kernel.processQuantum(chL, chR, this.lastMeasuredUs);
      const dtUs = (performance.now() - t0) * 1000;
      this.lastMeasuredUs = dtUs > 1 ? dtUs : 1;
    } else {
      const t0 = Date.now();
      this.kernel.processQuantum(chL, chR, this.lastMeasuredUs);
      const dtMs = Math.max(0, Date.now() - t0);
      // Unbiased stochastic sub-ms estimator: P(1ms boundary crossing) === true_duration_ms
      this.emaQuantumMs = this.emaQuantumMs * (127 / 128) + Math.min(dtMs, 2) * (1 / 128);
      const estUs = this.emaQuantumMs * 1000;
      this.lastMeasuredUs = estUs > 1 ? estUs : 1;
    }

    return true;
  }
}

if (typeof registerProcessor === 'function') {
  registerProcessor(ENGINE_AUDIO_WORKLET_PROCESSOR_NAME, EngineAudioDspWorkletProcessor);
}
