import { AudioBusId } from '@3engine/abi';
import {
  AUDIO_WORKLET_MODULE_URL,
  AudioPacketScratchEncoder,
  BuiltinProceduralAssetId,
  ENGINE_AUDIO_WORKLET_PROCESSOR_NAME,
  SabSpscAudioTransport,
  compileAudioDspModule,
} from '@3engine/audio-host';
import {
  type EngineBootstrapHandle,
  bootstrapEngine,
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

function resolveAppWasmBaseUrl(): string {
  const baseHref = new URL(import.meta.env.BASE_URL ?? './', window.location.href).href;
  return new URL('wasm', baseHref).href.replace(/\/+$/, '');
}

function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor(p * (sorted.length - 1))));
  return sorted[idx] ?? 0;
}

/**
 * Executes Gate 0.4 directly inside the browser's real `OfflineAudioContext` + `AudioWorkletGlobalScope`:
 * 1. Instantiates `#![no_std]` `engine_audio_dsp.wasm` with `{}` imports inside `AudioWorkletProcessor`
 *    and awaits `DSP_READY` deterministically (zero fixed-timeout race).
 * 2. Drives `64` spatialized occluded looping 3D voices (`t = 0.003s .. 0.60s`), sampling quantum
 *    telemetry across active quanta to compute real `p50` / `p95` quantum timings (Mode A & Mode B).
 * 3. Triggers abrupt 64-voice stop/silence decay (`t = 0.60s .. 1.20s`) into the `$10^{-38}$` IIR subnormal zone.
 */
async function runBrowserAudioWorkletGate04(
  wasmUrl = `${resolveAppWasmBaseUrl()}/engine_audio_dsp.wasm`,
): Promise<BrowserAudioGate04Result> {
  const sampleRate = 48_000;
  const totalFrames = Math.floor(sampleRate * 1.2); // 1.2s = 57,600 frames = 450 quanta
  const offlineCtx = new OfflineAudioContext(2, totalFrames, sampleRate);

  await offlineCtx.audioWorklet.addModule(AUDIO_WORKLET_MODULE_URL);

  const dspModule = await compileAudioDspModule(wasmUrl);
  const workletNode = new AudioWorkletNode(offlineCtx, ENGINE_AUDIO_WORKLET_PROCESSOR_NAME, {
    numberOfInputs: 0,
    numberOfOutputs: 1,
    outputChannelCount: [2],
  });
  workletNode.connect(offlineCtx.destination);

  const useSab =
    Boolean(window.crossOriginIsolated) && typeof SharedArrayBuffer !== 'undefined';
  const spsc = useSab ? new SabSpscAudioTransport() : null;
  const encoder = new AudioPacketScratchEncoder();

  // Pre-seed 64 spatial occluded 3D voices across all buses & azimuths
  const seedPackets: Uint32Array[] = [];
  seedPackets.push(new Uint32Array(encoder.encodeSetListenerPos(0, 2, 0, 1)));
  seedPackets.push(new Uint32Array(encoder.encodeSetListenerRot(0, 0, 0, 1, 1)));

  const loopAssets = [
    BuiltinProceduralAssetId.CombatMusicStem,
    BuiltinProceduralAssetId.DecorrelatedWindAmbience,
    BuiltinProceduralAssetId.CriticalPing,
    BuiltinProceduralAssetId.RifleShot,
  ];

  for (let v = 0; v < 64; v++) {
    const angle = (v / 64) * Math.PI * 2;
    const dist = 4 + (v % 8) * 2.5;
    const words = encoder.encodePlayVoice({
      voiceId: v + 1,
      assetId: loopAssets[v % loopAssets.length]!,
      busId: v % 5 === 0 ? AudioBusId.Combat : AudioBusId.Ambience,
      priorityTier: (v % 4) + 1,
      looping: true,
      spatial3d: true,
      posX: Math.cos(angle) * dist,
      posY: 1.8 + (v % 3) * 0.5,
      posZ: Math.sin(angle) * dist,
      gain: 0.32,
      pitchRatio: 0.92 + (v % 7) * 0.03,
      obstruction: (v % 5) * 0.2,
      occlusion: ((v + 2) % 6) * 0.16,
      reverbSend: 0.35,
      fadeSamples: 64,
    });
    seedPackets.push(new Uint32Array(words));
  }

  if (spsc) {
    for (const pkt of seedPackets) spsc.enqueuePacketWords(pkt, 0);
    spsc.flush(1);
  }

  let peakActiveVoices = 0;
  let lastModeBUnderruns = 0;
  let lastModeBQuantumUs = 0;
  const activeQuantumSamplesUs: number[] = [];
  const decayQuantumSamplesUs: number[] = [];
  let inDecayPhase = false;

  let dspReadyResolved = false;
  let modeBProbeResolve: (() => void) | null = null;

  const dspReadyPromise = new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => {
      reject(new Error('Timed out awaiting AudioWorklet DSP_READY (10s)'));
    }, 10_000);

    workletNode.port.onmessage = (ev) => {
      const data = ev.data;
      if (data && typeof data === 'object' && 'type' in data && data.type === 'DSP_READY') {
        clearTimeout(timeout);
        dspReadyResolved = true;
        resolve();
        return;
      }
      // Mode B returned 4,160 B transferable batch carries stamped AudioWorklet telemetry in words 4..9
      if (data instanceof ArrayBuffer && data.byteLength === 4160) {
        const u32 = new Uint32Array(data);
        const voices = u32[4] ?? 0;
        const qUs = (u32[5] ?? 0) / 256;
        const underruns = u32[8] ?? 0;
        if (voices > peakActiveVoices) peakActiveVoices = voices;
        if (qUs > 0) {
          lastModeBQuantumUs = qUs;
          (inDecayPhase ? decayQuantumSamplesUs : activeQuantumSamplesUs).push(qUs);
        }
        lastModeBUnderruns = Math.max(lastModeBUnderruns, underruns);
        modeBProbeResolve?.();
        modeBProbeResolve = null;
      }
    };
  });

  workletNode.port.postMessage({
    type: 'INIT_DSP',
    dspModule,
    ringSab: spsc ? spsc.sharedRingBuffer : null,
    sampleRate,
  });

  // Deterministic Mode B telemetry probe helper (posts a 0-packet batch & awaits stamped return)
  const probeModeBTelemetry = async (): Promise<void> => {
    const probeBuf = new ArrayBuffer(4160);
    const u32 = new Uint32Array(probeBuf);
    u32[0] = 0;
    u32[1] = 0x41554431;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        modeBProbeResolve = null;
        resolve();
      }, 200);
      modeBProbeResolve = () => {
        clearTimeout(timer);
        resolve();
      };
      workletNode.port.postMessage(probeBuf, [probeBuf]);
    });
  };

  // Suspend at Quantum 1 (`128 / 48000`) and deterministically await `DSP_READY`
  void offlineCtx.suspend(128 / sampleRate).then(async () => {
    if (!dspReadyResolved) {
      await dspReadyPromise;
    }
    if (!spsc) {
      const batchBuf = new ArrayBuffer(4160);
      const u32 = new Uint32Array(batchBuf);
      u32[0] = seedPackets.length;
      u32[1] = 0x41554431;
      let dst = 16;
      for (const pkt of seedPackets) {
        u32.set(pkt, dst);
        dst += 8;
      }
      workletNode.port.postMessage(batchBuf, [batchBuf]);
    }
    await offlineCtx.resume();
  });

  // Sample quantum telemetry across 20 active timestamps (`t = 0.04s .. 0.56s`) for real p50/p95 stats
  const activeSampleCount = 20;
  for (let s = 0; s < activeSampleCount; s++) {
    const tSec = 0.04 + (s / (activeSampleCount - 1)) * 0.52;
    void offlineCtx.suspend(tSec).then(async () => {
      if (spsc) {
        const telem = spsc.readTelemetry();
        if (telem.activeVoices > peakActiveVoices) peakActiveVoices = telem.activeVoices;
        if (telem.quantumUs > 0) activeQuantumSamplesUs.push(telem.quantumUs);
      } else {
        await probeModeBTelemetry();
      }
      await offlineCtx.resume();
    });
  }

  // Suspend at t = 0.60s to silence all 64 voices and enter subnormal decay phase
  void offlineCtx.suspend(0.6).then(async () => {
    if (spsc) {
      const telem = spsc.readTelemetry();
      if (telem.activeVoices > peakActiveVoices) peakActiveVoices = telem.activeVoices;
      if (telem.quantumUs > 0) activeQuantumSamplesUs.push(telem.quantumUs);
      for (let v = 0; v < 64; v++) {
        spsc.enqueuePacketWords(encoder.encodeStopVoice(v + 1, 64), 0);
      }
      spsc.flush(2);
    } else {
      await probeModeBTelemetry();
      const stopBuf = new ArrayBuffer(4160);
      const u32 = new Uint32Array(stopBuf);
      u32[0] = 64;
      u32[1] = 0x41554431;
      let dst = 16;
      for (let v = 0; v < 64; v++) {
        u32.set(encoder.encodeStopVoice(v + 1, 64), dst);
        dst += 8;
      }
      workletNode.port.postMessage(stopBuf, [stopBuf]);
    }
    inDecayPhase = true;
    await offlineCtx.resume();
  });

  // Sample decay phase (`t = 0.85s .. 1.15s`)
  for (let s = 0; s < 6; s++) {
    const tSec = 0.85 + s * 0.06;
    void offlineCtx.suspend(tSec).then(async () => {
      if (spsc) {
        const telem = spsc.readTelemetry();
        if (telem.quantumUs > 0) decayQuantumSamplesUs.push(telem.quantumUs);
      } else {
        await probeModeBTelemetry();
      }
      await offlineCtx.resume();
    });
  }

  const rendered = await offlineCtx.startRendering();
  const chL = rendered.getChannelData(0);
  const chR = rendered.getChannelData(1);

  let sumSqActiveL = 0;
  let sumSqActiveR = 0;
  let stereoDiff = 0;
  const activeStart = 2048;
  const activeEnd = Math.floor(sampleRate * 0.55);
  for (let i = activeStart; i < activeEnd; i++) {
    const l = chL[i]!;
    const r = chR[i]!;
    sumSqActiveL += l * l;
    sumSqActiveR += r * r;
    stereoDiff += Math.abs(l - r);
  }
  const activeCount = Math.max(1, activeEnd - activeStart);

  let sumSqDecayL = 0;
  const decayStart = Math.floor(sampleRate * 0.85);
  for (let i = decayStart; i < totalFrames; i++) {
    const l = chL[i]!;
    sumSqDecayL += l * l;
  }
  const decayCount = Math.max(1, totalFrames - decayStart);

  let maxAbs = 0;
  let hasNonFinite = false;
  for (let i = 0; i < totalFrames; i++) {
    const l = chL[i]!;
    const r = chR[i]!;
    if (!Number.isFinite(l) || !Number.isFinite(r)) {
      hasNonFinite = true;
      break;
    }
    const al = Math.abs(l);
    const ar = Math.abs(r);
    if (al > maxAbs) maxAbs = al;
    if (ar > maxAbs) maxAbs = ar;
  }

  const endTelem = spsc ? spsc.readTelemetry() : null;
  const p50QuantumUs = percentile(activeQuantumSamplesUs, 0.5);
  const p95QuantumUs = percentile(activeQuantumSamplesUs, 0.95);
  const decayQUs =
    decayQuantumSamplesUs.length > 0
      ? percentile(decayQuantumSamplesUs, 0.5)
      : (endTelem?.quantumUs ?? lastModeBQuantumUs);

  return {
    sampleRate,
    renderedFrames: rendered.length,
    activeRmsL: Math.sqrt(sumSqActiveL / activeCount),
    activeRmsR: Math.sqrt(sumSqActiveR / activeCount),
    decayRmsL: Math.sqrt(sumSqDecayL / decayCount),
    maxAbsSample: maxAbs,
    stereoDiffEnergy: stereoDiff / activeCount,
    hasNonFinite,
    peakActiveVoices: peakActiveVoices || (endTelem?.activeVoices ?? 0),
    activeQuantumUs: p95QuantumUs || (endTelem?.quantumUs ?? lastModeBQuantumUs),
    p50QuantumUs,
    p95QuantumUs,
    decayQuantumUs: decayQUs,
    sampledQuantaCount: activeQuantumSamplesUs.length + decayQuantumSamplesUs.length,
    underruns: spsc ? (endTelem?.underrunCount ?? 0) : lastModeBUnderruns,
  };
}

function showRuntimeErrorBanner(message: string): void {
  let banner = document.getElementById('e3-runtime-error-banner');
  if (!banner) {
    banner = document.createElement('div');
    banner.id = 'e3-runtime-error-banner';
    banner.setAttribute('role', 'alert');
    Object.assign(banner.style, {
      position: 'fixed',
      bottom: '16px',
      left: '50%',
      transform: 'translateX(-50%)',
      maxWidth: 'min(640px, 92vw)',
      padding: '10px 16px',
      borderRadius: '8px',
      backgroundColor: '#2c1218',
      border: '1px solid #f43f5e',
      color: '#ffe4e6',
      fontFamily: 'system-ui, -apple-system, sans-serif',
      fontSize: '13px',
      zIndex: '20',
      pointerEvents: 'auto',
    });
    document.body.appendChild(banner);
  }
  banner.textContent = `3.engine runtime notice: ${message}`;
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

window.__RUN_AUDIO_GATE_04__ = runBrowserAudioWorkletGate04;
window.__ENGINE_RUNTIME_ERRORS__ = [];

async function startSandbox(): Promise<EngineBootstrapHandle> {
  const canvas = document.getElementById('engine-canvas') as HTMLCanvasElement | null;
  const uiMount = document.getElementById('ui-layer') as HTMLElement | null;
  if (!canvas || !uiMount) {
    throw new Error('Missing #engine-canvas or #ui-layer mount elements');
  }

  const flags = parseEngineUrlFlags(window.location.search);
  const handle = await bootstrapEngine({
    canvas,
    uiMount,
    wasmBaseUrl: resolveAppWasmBaseUrl(),
    forceWebGL: flags.forceWebGL,
    forceModeB: flags.forceModeB,
    forceSimd128: flags.forceSimd128,
    quality: flags.quality,
    enablePostProcessing: !flags.disablePostProcessing,
    enableHud: !flags.disableHud,
    onRuntimeError: (err) => {
      const msg = err.message || String(err);
      window.__ENGINE_RUNTIME_ERRORS__?.push(msg);
      showRuntimeErrorBanner(msg);
      console.error('[3.engine runtime error]', err);
    },
  });

  window.__ENGINE__ = handle;
  return handle;
}

window.__ENGINE_READY__ = startSandbox().catch((err) => {
  const msg = err instanceof Error ? `${err.message}\n${err.stack ?? ''}` : String(err);
  window.__ENGINE_BOOT_ERROR__ = msg;
  showRuntimeErrorBanner(err instanceof Error ? err.message : String(err));
  console.error('[3.engine boot error]', err);
  throw err;
});
