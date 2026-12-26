import {
  type EngineBootstrapHandle,
  bootstrapEngine,
  detectEngineHostCapabilities,
  parseEngineUrlFlags,
} from '@3engine/engine-runtime';

export interface BrowserAudioGate04Result {
  readonly sampleRate: number;
  readonly renderedFrames: number;
  readonly activeRmsL: number;
  readonly activeRmsR: number;
  readonly decayRmsL: number;
  readonly maxAbsSample: number;
  readonly stereoDiffEnergy: number;
  readonly hasNonFinite: boolean;
  readonly peakActiveVoices: number;
  readonly activeQuantumUs: number;
  readonly p50QuantumUs: number;
  readonly p95QuantumUs: number;
  readonly decayQuantumUs: number;
  readonly sampledQuantaCount: number;
  readonly underruns: number;
}

declare global {
  interface Window {
    __ENGINE__?: EngineBootstrapHandle;
    __ENGINE_READY__?: Promise<EngineBootstrapHandle>;
    __ENGINE_BOOT_ERROR__?: string;
    __ENGINE_RUNTIME_ERRORS__?: string[];
    __RUN_AUDIO_GATE_04__?: (wasmUrl?: string) => Promise<BrowserAudioGate04Result>;
  }
}

export const benchCapabilities = detectEngineHostCapabilities();

function resolveBenchWasmBaseUrl(): string {
  const baseHref = new URL(import.meta.env.BASE_URL ?? './', window.location.href).href;
  return new URL('wasm', baseHref).href.replace(/\/+$/, '');
}

window.__ENGINE_RUNTIME_ERRORS__ = [];

async function bootBenchHarness(): Promise<EngineBootstrapHandle> {
  const canvas = document.getElementById('bench-canvas') as HTMLCanvasElement | null;
  const uiMount = document.getElementById('ui-layer') as HTMLElement | null;
  if (!canvas || !uiMount) {
    throw new Error('Missing #bench-canvas or #ui-layer mount elements');
  }

  const flags = parseEngineUrlFlags(window.location.search);
  const handle = await bootstrapEngine({
    canvas,
    uiMount,
    wasmBaseUrl: resolveBenchWasmBaseUrl(),
    forceWebGL: flags.forceWebGL,
    forceModeB: flags.forceModeB,
    forceSimd128: flags.forceSimd128,
    quality: flags.quality,
    enablePostProcessing: !flags.disablePostProcessing,
    enableHud: !flags.disableHud,
    onRuntimeError: (err) => {
      const msg = err.message || String(err);
      window.__ENGINE_RUNTIME_ERRORS__?.push(msg);
      console.error('[3.engine bench runtime error]', err);
    },
  });

  window.__ENGINE__ = handle;
  return handle;
}

window.__ENGINE_READY__ = bootBenchHarness().catch((err) => {
  const msg = err instanceof Error ? `${err.message}\n${err.stack ?? ''}` : String(err);
  window.__ENGINE_BOOT_ERROR__ = msg;
  console.error('[3.engine bench boot error]', err);
  throw err;
});
