import {
  AUDIO_SPSC_MAGIC,
  AUDIO_TRANSFER_ABI_MAJOR_SHIFT,
  AUDIO_TRANSFER_BATCH_BYTE_OFFSETS,
  AUDIO_TRANSFER_BATCH_TOTAL_BYTES,
  AudioBusId,
  DSP_ABI_VERSION_MAJOR,
} from './abi.generated';
import { AudioPacketScratchEncoder, BuiltinProceduralAssetId } from './packets';
import { SabSpscAudioTransport } from './transports';
import { compileAudioDspModuleWithBytes } from './wasm-loader';
import { ENGINE_AUDIO_WORKLET_PROCESSOR_NAME } from './worklet-constants';

export interface BrowserAudioGate04Options {
  readonly forceModeB?: boolean;
  readonly workletModuleUrl?: string;
  readonly sampleRate?: number;
}

export interface BrowserAudioGate04Result {
  readonly transportMode: 'sab-spsc' | 'transferable-pool';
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

function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor(p * (sorted.length - 1))));
  return sorted[idx] ?? 0;
}

function detectUrlForceModeB(): boolean {
  if (typeof window === 'undefined' || typeof window.location?.search !== 'string') {
    return false;
  }
  const params = new URLSearchParams(window.location.search);
  const flag = (params.get('forceModeB') ?? '').toLowerCase();
  const mode = (params.get('mode') ?? '').toLowerCase();
  return flag === '1' || flag === 'true' || mode === 'b';
}

/**
 * Shared browser OfflineAudioContext AudioWorklet Gate 0.4 verification harness.
 * Used by both `apps/bench-harness` and `apps/sandbox` to avoid duplicating the 220-line runner.
 */
export async function runBrowserAudioWorkletGate04(
  wasmUrl: string,
  options?: BrowserAudioGate04Options,
): Promise<BrowserAudioGate04Result> {
  const sampleRate = options?.sampleRate ?? 48_000;
  const totalFrames = Math.floor(sampleRate * 1.2);
  const offlineCtx = new OfflineAudioContext(2, totalFrames, sampleRate);

  const workletUrl =
    options?.workletModuleUrl ?? (await import('./index')).AUDIO_WORKLET_MODULE_URL;
  await offlineCtx.audioWorklet.addModule(workletUrl);

  const compiled = await compileAudioDspModuleWithBytes(wasmUrl);
  const workletNode = new AudioWorkletNode(offlineCtx, ENGINE_AUDIO_WORKLET_PROCESSOR_NAME, {
    numberOfInputs: 0,
    numberOfOutputs: 1,
    outputChannelCount: [2],
  });
  workletNode.connect(offlineCtx.destination);

  const forceModeB = options?.forceModeB ?? detectUrlForceModeB();
  const useSab =
    !forceModeB &&
    Boolean((globalThis as { crossOriginIsolated?: boolean }).crossOriginIsolated) &&
    typeof SharedArrayBuffer !== 'undefined';
  const transportMode: 'sab-spsc' | 'transferable-pool' = useSab
    ? 'sab-spsc'
    : 'transferable-pool';
  const spsc = useSab ? new SabSpscAudioTransport() : null;
  const encoder = new AudioPacketScratchEncoder();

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
  let modeBAckResolve: (() => void) | null = null;
  let modeBAckReject: ((err: Error) => void) | null = null;

  let gateAborted = false;
  let abortGateReject: ((err: Error) => void) | null = null;
  const gateAbortPromise = new Promise<never>((_resolve, reject) => {
    abortGateReject = reject;
  });
  gateAbortPromise.catch(() => {});

  const failGate = (err: unknown): void => {
    if (gateAborted) return;
    gateAborted = true;
    const error = err instanceof Error ? err : new Error(String(err));
    modeBAckReject?.(error);
    modeBAckResolve = null;
    modeBAckReject = null;
    abortGateReject?.(error);
    void offlineCtx.resume().catch(() => {});
  };

  let readyTimeout: ReturnType<typeof setTimeout> | undefined;
  let rendered: AudioBuffer;
  try {
    workletNode.onprocessorerror = () => {
      failGate(new Error('AudioWorkletProcessor raised processorerror during Gate 0.4'));
    };
    workletNode.port.onmessageerror = () => {
      failGate(new Error('AudioWorklet MessagePort deserialization error during Gate 0.4'));
    };

    const dspReadyPromise = new Promise<void>((resolve, reject) => {
      readyTimeout = setTimeout(() => {
        reject(new Error('Timed out awaiting AudioWorklet DSP_READY (10s)'));
      }, 10_000);

      workletNode.port.onmessage = (ev) => {
        const data = ev.data;
        if (data && typeof data === 'object' && 'type' in data) {
          if (data.type === 'DSP_READY') {
            if (readyTimeout !== undefined) clearTimeout(readyTimeout);
            dspReadyResolved = true;
            resolve();
            return;
          }
          if (data.type === 'DSP_ERROR') {
            if (readyTimeout !== undefined) clearTimeout(readyTimeout);
            const msg =
              'message' in data && typeof data.message === 'string'
                ? data.message
                : 'AudioWorklet DSP_ERROR';
            const err = new Error(msg);
            reject(err);
            failGate(err);
            return;
          }
        }
        if (data instanceof ArrayBuffer && data.byteLength === AUDIO_TRANSFER_BATCH_TOTAL_BYTES) {
          const u32 = new Uint32Array(data);
          const voices = u32[AUDIO_TRANSFER_BATCH_BYTE_OFFSETS.activeVoices >>> 2] ?? 0;
          const qUs = (u32[AUDIO_TRANSFER_BATCH_BYTE_OFFSETS.quantumUsQ8 >>> 2] ?? 0) / 256;
          const underruns = u32[AUDIO_TRANSFER_BATCH_BYTE_OFFSETS.underrunCount >>> 2] ?? 0;
          if (voices > peakActiveVoices) peakActiveVoices = voices;
          if (qUs > 0) {
            lastModeBQuantumUs = qUs;
            (inDecayPhase ? decayQuantumSamplesUs : activeQuantumSamplesUs).push(qUs);
          }
          lastModeBUnderruns = Math.max(lastModeBUnderruns, underruns);
          const ack = modeBAckResolve;
          modeBAckResolve = null;
          modeBAckReject = null;
          ack?.();
        }
      };
    });
    dspReadyPromise.catch(() => {});

    try {
      try {
        workletNode.port.postMessage({
          type: 'INIT_DSP',
          dspModule: compiled.module,
          ringSab: spsc ? spsc.sharedRingBuffer : null,
          sampleRate,
        });
      } catch (postErr) {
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
            ringSab: spsc ? spsc.sharedRingBuffer : null,
            sampleRate,
          },
          [rawBytes],
        );
      }
    } finally {
      compiled.release();
    }

    const sendModeBBatchAndAwaitAck = async (buf: ArrayBuffer): Promise<void> => {
      if (gateAborted) return;
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          modeBAckResolve = null;
          modeBAckReject = null;
          reject(new Error('Timed out awaiting Mode B AudioWorklet batch acknowledgment (2s)'));
        }, 2_000);
        modeBAckResolve = () => {
          clearTimeout(timer);
          resolve();
        };
        modeBAckReject = (err: Error) => {
          clearTimeout(timer);
          reject(err);
        };
        workletNode.port.postMessage(buf, [buf]);
      });
    };

    const probeModeBTelemetry = async (): Promise<void> => {
      const probeBuf = new ArrayBuffer(AUDIO_TRANSFER_BATCH_TOTAL_BYTES);
      const u32 = new Uint32Array(probeBuf);
      u32[AUDIO_TRANSFER_BATCH_BYTE_OFFSETS.packetCount >>> 2] = 0;
      u32[AUDIO_TRANSFER_BATCH_BYTE_OFFSETS.magic >>> 2] = AUDIO_SPSC_MAGIC;
      u32[AUDIO_TRANSFER_BATCH_BYTE_OFFSETS.flags >>> 2] =
        ((DSP_ABI_VERSION_MAJOR & 0xff) << AUDIO_TRANSFER_ABI_MAJOR_SHIFT) >>> 0;
      await sendModeBBatchAndAwaitAck(probeBuf);
    };

    const scheduleSuspend = (timeSec: number, handler: () => Promise<void>): void => {
      void offlineCtx
        .suspend(timeSec)
        .then(async () => {
          if (gateAborted) {
            await offlineCtx.resume().catch(() => {});
            return;
          }
          await handler();
          await offlineCtx.resume();
        })
        .catch((err) => {
          failGate(err);
        });
    };

    const pktWordStart = AUDIO_TRANSFER_BATCH_BYTE_OFFSETS.packets >>> 2;

    scheduleSuspend(128 / sampleRate, async () => {
      if (!dspReadyResolved) {
        await dspReadyPromise;
      }
      if (!spsc) {
        const batchBuf = new ArrayBuffer(AUDIO_TRANSFER_BATCH_TOTAL_BYTES);
        const u32 = new Uint32Array(batchBuf);
        u32[AUDIO_TRANSFER_BATCH_BYTE_OFFSETS.packetCount >>> 2] = seedPackets.length;
        u32[AUDIO_TRANSFER_BATCH_BYTE_OFFSETS.magic >>> 2] = AUDIO_SPSC_MAGIC;
        u32[AUDIO_TRANSFER_BATCH_BYTE_OFFSETS.flags >>> 2] =
          ((DSP_ABI_VERSION_MAJOR & 0xff) << AUDIO_TRANSFER_ABI_MAJOR_SHIFT) >>> 0;
        let dst = pktWordStart;
        for (const pkt of seedPackets) {
          u32.set(pkt, dst);
          dst += 8;
        }
        await sendModeBBatchAndAwaitAck(batchBuf);
      }
    });

    const activeSampleCount = 20;
    for (let s = 0; s < activeSampleCount; s++) {
      const tSec = 0.04 + (s / (activeSampleCount - 1)) * 0.52;
      scheduleSuspend(tSec, async () => {
        if (spsc) {
          const telem = spsc.readTelemetry();
          if (telem.activeVoices > peakActiveVoices) peakActiveVoices = telem.activeVoices;
          if (telem.quantumUs > 0) activeQuantumSamplesUs.push(telem.quantumUs);
        } else {
          await probeModeBTelemetry();
        }
      });
    }

    scheduleSuspend(0.6, async () => {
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
        const stopBuf = new ArrayBuffer(AUDIO_TRANSFER_BATCH_TOTAL_BYTES);
        const u32 = new Uint32Array(stopBuf);
        u32[AUDIO_TRANSFER_BATCH_BYTE_OFFSETS.packetCount >>> 2] = 64;
        u32[AUDIO_TRANSFER_BATCH_BYTE_OFFSETS.magic >>> 2] = AUDIO_SPSC_MAGIC;
        u32[AUDIO_TRANSFER_BATCH_BYTE_OFFSETS.flags >>> 2] =
          ((DSP_ABI_VERSION_MAJOR & 0xff) << AUDIO_TRANSFER_ABI_MAJOR_SHIFT) >>> 0;
        let dst = pktWordStart;
        for (let v = 0; v < 64; v++) {
          u32.set(encoder.encodeStopVoice(v + 1, 64), dst);
          dst += 8;
        }
        await sendModeBBatchAndAwaitAck(stopBuf);
      }
      inDecayPhase = true;
    });

    for (let s = 0; s < 6; s++) {
      const tSec = 0.85 + s * 0.06;
      scheduleSuspend(tSec, async () => {
        if (spsc) {
          const telem = spsc.readTelemetry();
          if (telem.quantumUs > 0) decayQuantumSamplesUs.push(telem.quantumUs);
        } else {
          await probeModeBTelemetry();
        }
      });
    }

    rendered = await Promise.race([offlineCtx.startRendering(), gateAbortPromise]);
  } finally {
    compiled.release();
    if (readyTimeout !== undefined) clearTimeout(readyTimeout);
    try {
      workletNode.port.postMessage({ type: 'SHUTDOWN' });
    } catch {
      // Port already closed
    }
    workletNode.onprocessorerror = null;
    workletNode.port.onmessage = null;
    workletNode.port.onmessageerror = null;
    workletNode.port.close();
    workletNode.disconnect();
  }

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
    transportMode,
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
