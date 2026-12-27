import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { brotliCompressSync, constants as zlibConstants } from 'node:zlib';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '../../..');

if (!isMainThread) {
  // Worker thread runs EngineAudioWorkletKernel on 64 active voices in SAB Mode A
  const { wasmPath, sab, warmupQuanta, activeQuanta, silentQuanta } = workerData;
  const hostMod = await import(
    `file://${resolve(repoRoot, 'packages/audio-host/dist/index.js').replace(/\\/g, '/')}`
  );
  const {
    AudioBusId,
    AudioPacketScratchEncoder,
    BuiltinProceduralAssetId,
    EngineAudioWorkletKernel,
    SabSpscAudioTransport,
  } = hostMod;

  const wasmBytes = new Uint8Array(readFileSync(wasmPath));
  const dspModule = await WebAssembly.compile(wasmBytes);
  const kernel = new EngineAudioWorkletKernel();
  kernel.initFromModule(dspModule, 48_000, sab);

  const outL = new Float32Array(128);
  const outR = new Float32Array(128);
  const transport = new SabSpscAudioTransport(sab);
  const enc = new AudioPacketScratchEncoder();

  // Spawn 64 looping heavily-occluded 3D voices across multiple buses
  const assets = [
    BuiltinProceduralAssetId.RifleShot,
    BuiltinProceduralAssetId.CombatMusicStem,
    BuiltinProceduralAssetId.SynthDialogue,
    BuiltinProceduralAssetId.DecorrelatedWindAmbience,
  ];
  for (let i = 0; i < 64; i++) {
    const angle = (i / 64) * Math.PI * 2;
    transport.enqueuePacketWords(
      enc.encodePlayVoice({
        voiceId: i + 1,
        assetId: assets[i & 3],
        busId: i % 5 === 0 ? AudioBusId.Dialogue : AudioBusId.Combat,
        priorityTier: (i % 5) + 1,
        looping: true,
        spatial3d: true,
        posX: Math.cos(angle) * 6,
        posY: 1.7,
        posZ: Math.sin(angle) * 6,
        gain: 0.75,
        obstruction: 0.65,
        occlusion: 0.45,
        reverbSend: 0.35,
      }),
    );
  }
  transport.flush(1);

  for (let q = 0; q < warmupQuanta; q++) {
    kernel.processQuantum(outL, outR);
  }

  const activeTimesMs = new Float64Array(activeQuanta);
  for (let q = 0; q < activeQuanta; q++) {
    const t0 = performance.now();
    kernel.processQuantum(outL, outR);
    activeTimesMs[q] = performance.now() - t0;
  }

  // Stop all 64 voices cleanly and measure silence/FDN decay quanta
  for (let i = 0; i < 64; i++) {
    transport.enqueuePacketWords(enc.encodeStopVoice(i + 1, 128));
  }
  transport.flush(2);
  for (let q = 0; q < 200; q++) {
    kernel.processQuantum(outL, outR);
  }

  const silentTimesMs = new Float64Array(silentQuanta);
  for (let q = 0; q < silentQuanta; q++) {
    const t0 = performance.now();
    kernel.processQuantum(outL, outR);
    silentTimesMs[q] = performance.now() - t0;
  }

  const sortedA = Array.from(activeTimesMs).sort((a, b) => a - b);
  const sortedS = Array.from(silentTimesMs).sort((a, b) => a - b);
  const pct = (arr, p) => arr[Math.min(arr.length - 1, Math.floor(arr.length * p))];

  const medianMs = pct(sortedA, 0.5);
  const p95Ms = pct(sortedA, 0.95);
  const p99Ms = pct(sortedA, 0.99);
  const silenceMedianMs = pct(sortedS, 0.5);
  const budgetMs = (128 / 48_000) * 1000; // 2.6667 ms

  parentPort.postMessage({
    activeQuanta,
    silentQuanta,
    medianMs,
    p95Ms,
    p99Ms,
    rtfMedian: medianMs / budgetMs,
    rtfP99: p99Ms / budgetMs,
    silenceMedianMs,
    underruns: transport.readTelemetry().underrunCount,
  });
} else {
  function measureFile(relPath) {
    const buf = readFileSync(resolve(repoRoot, relPath));
    const br = brotliCompressSync(buf, {
      params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 11 },
    });
    return { path: relPath, rawBytes: buf.byteLength, brotliBytes: br.byteLength };
  }

  // 1. Measure dist/ artifact sizes across all 5 JS packages + Wasm variants
  const artifacts = [
    'packages/audio-host/dist/index.js',
    'packages/audio-host/dist/worklet-entry.js',
    'packages/audio-host/dist/gerry_audio_dsp.wasm',
    'packages/audio-host/dist/gerry_audio_dsp.lite.wasm',
    'packages/audio/dist/index.js',
    'packages/audio/dist/occlusion/index.js',
    'packages/audio/dist/strings.js',
    'packages/audio-three/dist/index.js',
    'packages/audio-babylon/dist/index.js',
    'packages/audio-pack/dist/index.js',
    'packages/audio-pack/dist/cli.js',
  ].map(measureFile);

  // Include shared chunks in package dirs if emitted
  const { readdirSync, existsSync } = await import('node:fs');
  for (const pkg of ['audio-host', 'audio', 'audio-three', 'audio-babylon', 'audio-pack']) {
    const chunkDir = resolve(repoRoot, `packages/${pkg}/dist/chunks`);
    if (existsSync(chunkDir)) {
      for (const f of readdirSync(chunkDir)) {
        if (f.endsWith('.js')) {
          artifacts.push(measureFile(`packages/${pkg}/dist/chunks/${f}`));
        }
      }
    }
  }

  // 2. Run Worker-based 64-voice benchmark
  const { SabSpscAudioTransport } = await import(
    `file://${resolve(repoRoot, 'packages/audio-host/dist/index.js').replace(/\\/g, '/')}`
  );
  const sabTransport = new SabSpscAudioTransport();

  const workerResult = await new Promise((resolvePromise, rejectPromise) => {
    const worker = new Worker(new URL(import.meta.url), {
      workerData: {
        wasmPath: resolve(repoRoot, 'packages/audio-host/dist/gerry_audio_dsp.wasm'),
        sab: sabTransport.sharedRingBuffer,
        warmupQuanta: 300,
        activeQuanta: 5000,
        silentQuanta: 1000,
      },
    });
    worker.once('message', resolvePromise);
    worker.once('error', rejectPromise);
    worker.once('exit', (code) => {
      if (code !== 0) rejectPromise(new Error(`Benchmark worker exited with code ${code}`));
    });
  });

  // 3. OfflineAudioContext / deterministic offline quantum sweep RTF check
  // (Uses native global OfflineAudioContext if running in browser/polyfill, otherwise executes
  // deterministic offline 48 kHz quantum synthesis sweep of 5 seconds = 240,000 samples / 1,875 quanta)
  let offlineResult;
  if (typeof globalThis.OfflineAudioContext === 'function') {
    const t0 = performance.now();
    const offline = new globalThis.OfflineAudioContext(2, 48_000 * 5, 48_000);
    await offline.startRendering();
    const elapsedMs = performance.now() - t0;
    offlineResult = {
      kind: 'WebAudio OfflineAudioContext',
      durationSec: 5,
      renderMs: elapsedMs,
      rtf: elapsedMs / 5000,
    };
  } else {
    const hostMod = await import(
      `file://${resolve(repoRoot, 'packages/audio-host/dist/index.js').replace(/\\/g, '/')}`
    );
    const {
      AudioBusId,
      AudioPacketScratchEncoder,
      BuiltinProceduralAssetId,
      EngineAudioWorkletKernel,
      SabSpscAudioTransport: SabTx,
    } = hostMod;
    const tx = new SabTx();
    const k = new EngineAudioWorkletKernel();
    const mod = await WebAssembly.compile(
      new Uint8Array(readFileSync(resolve(repoRoot, 'packages/audio-host/dist/gerry_audio_dsp.wasm'))),
    );
    k.initFromModule(mod, 48_000, tx.sharedRingBuffer);
    const e = new AudioPacketScratchEncoder();
    for (let i = 0; i < 32; i++) {
      tx.enqueuePacketWords(
        e.encodePlayVoice({
          voiceId: i + 1,
          assetId: BuiltinProceduralAssetId.CombatMusicStem,
          busId: AudioBusId.Combat,
          priorityTier: 3,
          looping: true,
          spatial3d: true,
          posX: (i % 8) - 4,
          posY: 1.7,
          posZ: -4,
        }),
      );
    }
    tx.flush(1);
    const oL = new Float32Array(128);
    const oR = new Float32Array(128);
    const quanta = 1875; // 5.0 seconds @ 48 kHz
    const t0 = performance.now();
    for (let q = 0; q < quanta; q++) {
      k.processQuantum(oL, oR);
    }
    const renderMs = performance.now() - t0;
    offlineResult = {
      kind: 'Node Offline Quantum Render (no browser OfflineAudioContext)',
      durationSec: 5,
      renderMs,
      rtf: renderMs / 5000,
    };
  }

  console.log(JSON.stringify({ artifacts, workerResult, offlineResult }, null, 2));
}
