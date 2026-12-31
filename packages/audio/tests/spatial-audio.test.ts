import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { MessageChannel } from 'node:worker_threads';
import {
  EngineAudioWorkletKernel,
  type TransferableMessagePortLike,
} from '@gerry-engine/audio-host';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BuiltinProceduralAssetId,
  GAB_ENTRY_BYTES,
  GAB_HEADER_BYTES,
  GAB_MAGIC,
  GAB_VERSION,
  STREAM_PING_PONG_HALF_BYTES,
  computeDopplerPitch,
  createDefaultDopplerSettings,
  createSpatialAudio,
  getAudioStrings,
  resolveSpatialProfile,
} from '../src/index';

const FULL_WASM_PATH = resolve(import.meta.dirname, '../../abi/wasm/gerry_audio_dsp.wasm');
const LITE_WASM_PATH = resolve(
  import.meta.dirname,
  '../../audio-host/dist/gerry_audio_dsp.lite.wasm',
);
// Deterministic synthetic DSP quantum duration (µs) so parallel Vitest CPU preemption never triggers
// host-clock underruns while real streaming buffer starvation underruns still surface in `underrunCount`.
const MOCK_QUANTUM_ELAPSED_US = 50;

async function flushMessages(turns = 4): Promise<void> {
  for (let i = 0; i < turns; i++) {
    await new Promise<void>((r) => setTimeout(r, 1));
  }
}

async function pumpAudioFrames(
  audio: { update(dtSeconds?: number): unknown },
  kernel: EngineAudioWorkletKernel,
  outL: Float32Array,
  outR: Float32Array,
  frames = 18,
  dt = 1 / 60,
): Promise<void> {
  for (let i = 0; i < frames; i++) {
    audio.update(dt);
    await flushMessages(2);
    kernel.processQuantum(outL, outR, MOCK_QUANTUM_ELAPSED_US);
    await flushMessages(2);
  }
  audio.update(dt);
}

function buildMinimalGabBank(name: string, sampleFrames = 64): Uint8Array {
  const nameBytes = new TextEncoder().encode(name);
  const blockCount = Math.ceil(sampleFrames / 64);
  const adpcmData = new Uint8Array(blockCount * 36);
  // Set header pred=12000 for non-silent ADPCM block
  const adv = new DataView(adpcmData.buffer);
  adv.setInt16(0, 12000, true);
  adv.setUint8(2, 10);

  const tableEnd = GAB_HEADER_BYTES + GAB_ENTRY_BYTES;
  const nameOff = tableEnd;
  const dataOff = ((nameOff + nameBytes.length + 3) >>> 2) << 2;
  const totalBytes = dataOff + adpcmData.length;
  const buf = new Uint8Array(totalBytes);
  const dv = new DataView(buf.buffer);

  dv.setUint32(0, GAB_MAGIC, true);
  dv.setUint16(4, GAB_VERSION, true);
  dv.setUint16(6, 1, true);
  dv.setUint32(8, dataOff, true);
  dv.setUint32(12, 0, true);

  // Entry 0
  dv.setUint32(GAB_HEADER_BYTES + 0, nameOff, true);
  dv.setUint32(GAB_HEADER_BYTES + 4, nameBytes.length, true);
  dv.setUint32(GAB_HEADER_BYTES + 8, dataOff, true);
  dv.setUint32(GAB_HEADER_BYTES + 12, adpcmData.length, true);
  dv.setUint32(GAB_HEADER_BYTES + 16, sampleFrames, true);
  dv.setUint32(GAB_HEADER_BYTES + 20, 48_000, true);
  dv.setUint32(GAB_HEADER_BYTES + 24, 0, true);
  dv.setUint32(GAB_HEADER_BYTES + 28, 0, true);
  dv.setUint16(GAB_HEADER_BYTES + 32, 1, true);
  dv.setUint16(GAB_HEADER_BYTES + 34, 2, true); // AudioSampleFormat.ImaAdpcm

  buf.set(nameBytes, nameOff);
  buf.set(adpcmData, dataOff);
  return buf;
}

describe('@gerry-engine/audio — Facade, Buses, Zones, Doppler, Loader, Strings & Voice Ended', () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length > 0) {
      cleanups.pop()!();
    }
  });

  function installMockWebAudio(initialState: AudioContextState = 'running') {
    const g = globalThis as Record<string, unknown>;
    const origCtx = g.AudioContext;
    const origNode = g.AudioWorkletNode;
    const origNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    const origWin = Object.getOwnPropertyDescriptor(globalThis, 'window');

    const kernel = new EngineAudioWorkletKernel();
    const listeners = new Map<string, Set<() => void>>();
    const ctxState = { value: initialState };
    let closeCalls = 0;

    const mockContext = {
      get state() {
        return ctxState.value;
      },
      sampleRate: 48_000,
      destination: { label: 'ctx-dest' } as unknown as AudioNode,
      audioWorklet: {
        addModule: vi.fn(async () => {}),
      },
      addEventListener(type: string, cb: () => void) {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type)!.add(cb);
      },
      removeEventListener(type: string, cb: () => void) {
        listeners.get(type)?.delete(cb);
      },
      resume: vi.fn(async () => {
        ctxState.value = 'running';
        for (const cb of listeners.get('statechange') ?? []) cb();
      }),
      suspend: vi.fn(async () => {
        ctxState.value = 'suspended';
        for (const cb of listeners.get('statechange') ?? []) cb();
      }),
      close: vi.fn(async () => {
        closeCalls++;
        ctxState.value = 'closed';
      }),
      decodeAudioData: vi.fn(async (buf: ArrayBuffer) => {
        const samples = new Float32Array(128).fill(0.5);
        void buf;
        return {
          numberOfChannels: 1,
          length: 128,
          sampleRate: 48_000,
          duration: 128 / 48_000,
          getChannelData: () => samples,
        } as unknown as AudioBuffer;
      }),
    } as unknown as AudioContext;

    class MockWorkletNode {
      public readonly port: TransferableMessagePortLike;
      public onprocessorerror: ((ev: Event) => void) | null = null;
      public constructor() {
        const ch = new MessageChannel();
        ch.port1.start();
        ch.port2.start();
        this.port = ch.port1 as unknown as TransferableMessagePortLike;
        kernel.attachControlPort(ch.port2 as unknown as TransferableMessagePortLike);
      }
      public connect() {}
      public disconnect() {}
    }

    g.AudioContext = function () {
      return mockContext;
    };
    g.AudioWorkletNode = MockWorkletNode;

    cleanups.push(() => {
      g.AudioContext = origCtx;
      g.AudioWorkletNode = origNode;
      if (origNav) {
        Object.defineProperty(globalThis, 'navigator', origNav);
      } else {
        delete g.navigator;
      }
      if (origWin) {
        Object.defineProperty(globalThis, 'window', origWin);
      } else {
        delete g.window;
      }
    });

    return { kernel, mockContext, getCloseCalls: () => closeCalls };
  }

  it('resolves auto profile heuristics & localized EN/FR accessible strings', () => {
    expect(resolveSpatialProfile('lite')).toBe('lite');
    expect(resolveSpatialProfile('full')).toBe('full');
    expect(resolveSpatialProfile('auto')).toBe('full');

    const en = getAudioStrings('en');
    const fr = getAudioStrings('fr');
    expect(en.locale).toBe('en');
    expect(fr.locale).toBe('fr');
    expect(en.buses.dialogue).toBe('Dialogue');
    expect(fr.buses.dialogue).toBe('Dialogues');
    expect(fr.mute.length).toBeGreaterThan(3);
  });

  it('computes accurate signed Doppler pitch shift (approaching up, receding down, co-moving neutral)', () => {
    const settings = { ...createDefaultDopplerSettings(), enabled: true };
    const approaching = computeDopplerPitch(0, 0, 0, 0, 0, 0, 0, 0, -10, 0, 0, 34.33, 1.0, settings);
    const receding = computeDopplerPitch(0, 0, 0, 0, 0, 0, 0, 0, -10, 0, 0, -34.33, 1.0, settings);
    const comoving = computeDopplerPitch(0, 0, 0, 0, 0, -20, 0, 0, -10, 0, 0, -20, 1.0, settings);

    expect(approaching).toBeCloseTo(1.1111, 3);
    expect(receding).toBeCloseTo(0.9091, 3);
    expect(comoving).toBeCloseTo(1.0, 6);
  });

  it('drives buses, fades, reverbZones, idRange, .gab banks, I16 loader, voice.ended, and autoUnlock cleanly', async () => {
    const { kernel, mockContext, getCloseCalls } = installMockWebAudio('suspended');

    const winListeners = new Map<string, Set<EventListener>>();
    Object.defineProperty(globalThis, 'window', {
      value: {
        addEventListener: (t: string, fn: EventListener) => {
          if (!winListeners.has(t)) winListeners.set(t, new Set());
          winListeners.get(t)!.add(fn);
        },
        removeEventListener: (t: string, fn: EventListener) => {
          winListeners.get(t)?.delete(fn);
        },
      },
      configurable: true,
      writable: true,
    });

    const customDest = { label: 'submix-bus' } as unknown as AudioNode;
    let unlocked = false;
    const wasmBytes = new Uint8Array(readFileSync(FULL_WASM_PATH));

    const audio = await createSpatialAudio({
      context: mockContext,
      destination: customDest,
      profile: 'full',
      wasmUrl: wasmBytes,
      worldUnitsPerMeter: 100, // 100 world units = 1 meter
      idRange: { voiceStart: 30_000, voiceCount: 100, assetStart: 200, assetCount: 20 },
      locale: 'fr',
      onUnlocked: () => {
        unlocked = true;
      },
    });

    expect(audio.strings.locale).toBe('fr');
    expect(audio.profile).toBe('full');

    // Trigger pointerdown gesture -> autoUnlock resumes suspended AudioContext and removes listeners
    const pointerSet = winListeners.get('pointerdown');
    expect(pointerSet?.size).toBe(1);
    for (const fn of pointerSet!) {
      fn(new Event('pointerdown'));
    }
    await flushMessages(6);
    expect(unlocked).toBe(true);
    expect(winListeners.get('pointerdown')?.size ?? 0).toBe(0);

    // Load PCM via decodeAudioData -> I16
    const asset1 = await audio.load(new ArrayBuffer(32), { name: 'click_i16' });
    expect(asset1.id).toBe(200);
    expect(asset1.format).toBe(1); // PCM_I16

    // Load .gab IMA-ADPCM bank
    const gabBytes = buildMinimalGabBank('laser_adpcm', 64);
    const bank = await audio.loadBank(gabBytes);
    const laser = bank.get('laser_adpcm');
    expect(laser).toBeDefined();
    expect(laser!.id).toBe(201);
    expect(laser!.format).toBe(2); // IMA_ADPCM

    // Reverb zones blend & activeZoneId switch
    audio.reverbZones.add({
      id: 'cathedral',
      shape: 'sphere',
      center: [0, 0, -500], // 5m away at scale=100
      radius: 200,
      falloffMeters: 2,
      rt60Dc: 4.5,
      rt60Hf: 2.2,
      returnGain: 1.4,
    });
    audio.listener.setPosition(0, 0, -500);
    audio.update(1 / 60);
    expect(audio.reverbZones.currentZoneId).toBe('cathedral');
    expect(audio.reverbZones.currentConfig.rt60Dc).toBeCloseTo(4.5, 3);

    // Bus fadeTo
    audio.buses.fadeTo('music', 0.2, 100, 'linear');
    audio.update(0.05);
    expect(audio.buses.getGain('music')).toBeCloseTo(0.6, 2);
    audio.update(0.06);
    expect(audio.buses.getGain('music')).toBeCloseTo(0.2, 3);

    // SpatialSource & AudioVoice.ended resolution via voiceEndedSeq
    const src = audio.createSource(BuiltinProceduralAssetId.CriticalPing, {
      position: [100, 170, -200],
      bus: 'combat',
    });
    const voice = src.play();
    expect(voice.id).toBe(30_000);
    expect(voice.active).toBe(true);

    // Render Wasm audio quanta until CriticalPing finishes naturally -> EOF triggers voice.ended
    const outL = new Float32Array(128);
    const outR = new Float32Array(128);
    let endReason: string | null = null;
    void voice.ended.then((r) => {
      endReason = r;
    });

    for (let q = 0; q < 80; q++) {
      audio.update(128 / 48_000);
      await flushMessages(2);
      kernel.processQuantum(outL, outR, MOCK_QUANTUM_ELAPSED_US);
      if (endReason !== null) break;
    }
    await flushMessages(6);
    audio.update(1 / 60);
    expect(endReason).toBe('eof');
    expect(voice.active).toBe(false);

    await audio.dispose();
    expect(getCloseCalls()).toBe(0); // Caller-supplied context must never be closed!
  });

  it('supports profile lite 16 MiB Wasm binary cleanly', async () => {
    const { kernel } = installMockWebAudio('running');
    const liteBytes = new Uint8Array(readFileSync(LITE_WASM_PATH));

    const audio = await createSpatialAudio({
      profile: 'lite',
      wasmUrl: liteBytes,
      autoUnlock: false,
    });
    expect(audio.profile).toBe('lite');
    expect(audio.host.slabCapacityBytes).toBe(16 * 1024 * 1024);
    expect(kernel.exports?.dsp_slab_capacity_bytes()).toBe(16 * 1024 * 1024);
    await audio.dispose();
  });

  it('survives 100 load/unload cycles on 16 MiB lite slab with 0 B leaked & defers unload while voices play', async () => {
    const { kernel } = installMockWebAudio('running');
    const liteBytes = new Uint8Array(readFileSync(LITE_WASM_PATH));

    const audio = await createSpatialAudio({
      profile: 'lite',
      wasmUrl: liteBytes,
      autoUnlock: false,
    });

    const baselineStats = audio.host.uploader.getSlabStats();
    expect(baselineStats.usedBytes).toBe(0);

    // 1. Safe ref-counted unload while 2 voices are active
    const pcm256k = new Int16Array(128 * 1024); // 256 KiB
    for (let i = 0; i < pcm256k.length; i++) {
      pcm256k[i] = Math.round(Math.sin(i * 0.05) * 12000);
    }
    const assetActive = await audio.load({ pcmData: pcm256k, channels: 1, sampleRateHz: 48_000 });
    const v1 = audio.play(assetActive, { loop: true, spatial3d: false });
    const v2 = audio.play(assetActive, { loop: true, spatial3d: false });
    audio.update(1 / 60);
    await flushMessages(3);
    const outL = new Float32Array(128);
    const outR = new Float32Array(128);
    kernel.processQuantum(outL, outR, MOCK_QUANTUM_ELAPSED_US);
    await flushMessages(2);

    audio.unload(assetActive);
    expect(audio.host.uploader.getSlabStats().usedBytes).toBeGreaterThan(0); // Must NOT free while playing!
    expect(() => audio.play(assetActive)).toThrow();

    v1.stop(16);
    await pumpAudioFrames(audio, kernel, outL, outR, 18);
    await expect(v1.ended).resolves.toBe('stopped');
    expect(audio.host.uploader.getSlabStats().usedBytes).toBeGreaterThan(0); // Still 1 ref (v2) active!

    v2.stop(16);
    await pumpAudioFrames(audio, kernel, outL, outR, 18);
    await expect(v2.ended).resolves.toBe('stopped');
    expect(audio.host.uploader.getSlabStats().usedBytes).toBe(0); // Freed immediately when refCount hits 0!

    // 2. 100 cumulative load/unload cycles totaling > 32 MiB across 16 MiB lite slab (mixed sizes prove coalescing)
    const pcm192k = new Int16Array(96 * 1024); // 192 KiB
    const pcm320k = new Int16Array(160 * 1024); // 320 KiB
    const pcm512k = new Int16Array(256 * 1024); // 512 KiB
    const shapes = [pcm192k, pcm320k, pcm512k] as const;
    for (let cycle = 0; cycle < 100; cycle++) {
      const pcm = shapes[cycle % shapes.length]!;
      const a = await audio.load({ pcmData: pcm, channels: 1, sampleRateHz: 48_000 });
      expect(a.byteLength).toBe(pcm.byteLength);
      audio.unload(a);
    }

    const endStats = audio.host.uploader.getSlabStats();
    expect(endStats.usedBytes).toBe(0);
    expect(endStats.freeBytes).toBe(baselineStats.freeBytes);
    expect(endStats.freeBlockCount).toBe(1);
    await audio.dispose();
  }, 15_000);

  it('handles 64-voice simultaneous stop burst with 0 missed voice finals and defers spawn-burst occlusion probes (>4/frame)', async () => {
    let customRayCalls = 0;
    const { kernel } = installMockWebAudio('running');
    const wasmBytes = new Uint8Array(readFileSync(FULL_WASM_PATH));

    const audio = await createSpatialAudio({
      profile: 'full',
      wasmUrl: wasmBytes,
      autoUnlock: false,
      occlusion: {
        maxRaysPerFrame: 20, // 4 targets * 5 rays per update()
        raycast: (_ox, _oy, _oz, _dx, _dy, _dz, _maxDist, outHit) => {
          customRayCalls++;
          outHit.toi = 2.0;
          outHit.exitToi = 2.5;
          outHit.absorption = 0.85;
          outHit.enclosureWall = true;
          outHit.occluderId = 1;
          return true;
        },
      },
    });

    // 1. Spawn 64 spatial voices in one frame: only first 4 probe synchronously (<= 20 rays); remaining 60 defer!
    const voices = [];
    for (let i = 0; i < 64; i++) {
      voices.push(
        audio.play(BuiltinProceduralAssetId.CombatMusicStem, {
          position: [5 + (i & 7), 1.7, -5],
          loop: true,
        }),
      );
    }
    expect(customRayCalls).toBe(4 * 5);
    expect(audio.activeVoiceCount).toBe(64);

    // Next update() drains deferred targets within maxRaysPerFrame budget
    audio.update(1 / 60);
    expect(customRayCalls).toBeGreaterThan(20);
    expect(customRayCalls).toBeLessThanOrEqual(45);

    await flushMessages(3);
    const outL = new Float32Array(128);
    const outR = new Float32Array(128);
    kernel.processQuantum(outL, outR, MOCK_QUANTUM_ELAPSED_US);
    await flushMessages(3);

    // 2. Simultaneous 64-voice stop burst in one frame (> 32 ring capacity!)
    for (let i = 0; i < voices.length; i++) {
      voices[i]!.stop(0);
    }
    await pumpAudioFrames(audio, kernel, outL, outR, 18);

    const telem = audio.update(1 / 60);
    expect(telem.activeVoices).toBe(0);
    expect(audio.activeVoiceCount).toBe(0);

    const resolvedReasons = await Promise.all(voices.map((v) => v.ended));
    expect(resolvedReasons.every((r) => r === 'stopped')).toBe(true);

    // Also verify exact 30-voice burst (<= 32 ring) leaves zero ghosts alongside 10 surviving voices
    const cohortB = [];
    for (let i = 0; i < 40; i++) {
      cohortB.push(
        audio.play(BuiltinProceduralAssetId.CombatMusicStem, {
          position: [3, 1.7, -3],
          loop: true,
          obstruction: 0,
          occlusion: 0,
          reverbSend: 0.2,
        }),
      );
    }
    await pumpAudioFrames(audio, kernel, outL, outR, 4);

    for (let i = 0; i < 30; i++) {
      cohortB[i]!.stop(0);
    }
    await pumpAudioFrames(audio, kernel, outL, outR, 18);

    const telem2 = audio.update(1 / 60);
    expect(telem2.activeVoices).toBe(10);
    expect(audio.activeVoiceCount).toBe(10);
    await Promise.all(cohortB.slice(0, 30).map((v) => v.ended));
    for (let i = 30; i < 40; i++) {
      expect(cohortB[i]!.active).toBe(true);
    }

    await audio.dispose();
  });

  it('streams 4 concurrent .gab IMA-ADPCM tracks within <= 2.0 MiB ping-pong slab, 0 underruns, 8 ms crossfade & clean unload', async () => {
    const { kernel } = installMockWebAudio('running');
    const wasmBytes = new Uint8Array(readFileSync(FULL_WASM_PATH));

    const audio = await createSpatialAudio({
      profile: 'full',
      wasmUrl: wasmBytes,
      autoUnlock: false,
    });

    // Build a 1.8 s 48 kHz mono IMA-ADPCM .gab stream split into 0.9 s chunks (<= 256 KiB half slab)
    const sampleFrames = 86_400; // 1.8 s @ 48 kHz -> triggers low watermark on chunk 0 immediately (< 1.0 s remaining)
    const gabBytes = buildMinimalGabBank('stream_loop', sampleFrames);
    // Fill each 36-byte block with non-zero alternating step/nibble energy
    for (let off = GAB_HEADER_BYTES + GAB_ENTRY_BYTES + 16; off < gabBytes.length - 36; off += 36) {
      gabBytes[off] = 0x20;
      gabBytes[off + 1] = 0x10;
      gabBytes[off + 2] = 12;
      gabBytes.fill(0x77, off + 4, off + 36);
    }

    const streams = [];
    for (let i = 0; i < 4; i++) {
      const s = await audio.stream(gabBytes, {
        bus: 'music',
        spatial3d: false,
        chunkFrames: 43_200, // 0.9 s per ping-pong half -> cleanly alternates A -> B
      });
      streams.push(s);
    }

    expect(STREAM_PING_PONG_HALF_BYTES).toBe(256 * 1024);
    const slabWhileStreaming = audio.host.uploader.getSlabStats();
    expect(slabWhileStreaming.usedBytes).toBeLessThanOrEqual(2 * 1024 * 1024); // 4 * 512 KiB = 2.0 MiB

    const outL = new Float32Array(128);
    const outR = new Float32Array(128);
    const dt = 0.025; // advance 25 ms per simulation step

    // Run until all 4 streams have received streamRefillMask refills and executed >= 1 crossfade handoff
    for (let step = 0; step < 60; step++) {
      audio.update(dt);
      await flushMessages(3);
      for (let q = 0; q < 9; q++) {
        kernel.processQuantum(outL, outR, MOCK_QUANTUM_ELAPSED_US);
      }
      await flushMessages(3);
      if (streams.every((s) => s.chunkCountCommitted >= 2 && s.crossfadesExecuted >= 1)) {
        break;
      }
    }

    for (const s of streams) {
      expect(s.chunkCountCommitted).toBeGreaterThanOrEqual(2);
      expect(s.crossfadesExecuted).toBeGreaterThanOrEqual(1);
    }

    // Wait for natural EOF of non-looping streams -> final chunk committed with streamSlot=0xff => 0 underruns!
    for (let step = 0; step < 60; step++) {
      const t = audio.update(dt);
      if (streams.every((s) => s.isSlabFreed)) {
        expect(t.underrunCount).toBe(0);
        break;
      }
      await flushMessages(3);
      for (let q = 0; q < 9; q++) {
        kernel.processQuantum(outL, outR, MOCK_QUANTUM_ELAPSED_US);
      }
      await flushMessages(3);
    }
    audio.update(dt);
    expect(streams.every((s) => s.isSlabFreed)).toBe(true);

    // Also explicitly test stop() + unload() freeing ping-pong slabs safely after fade-out
    const streamStop = await audio.stream(gabBytes, {
      bus: 'ambience',
      loop: true,
      chunkFrames: 43_200,
    });
    const streamUnload = await audio.stream(gabBytes, {
      bus: 'ambience',
      loop: true,
      chunkFrames: 43_200,
    });
    audio.update(1 / 60);
    await flushMessages(3);
    kernel.processQuantum(outL, outR, MOCK_QUANTUM_ELAPSED_US);
    await flushMessages(3);
    expect(audio.host.uploader.getSlabStats().usedBytes).toBe(1024 * 1024);

    streamStop.stop(32);
    audio.unload(streamUnload);
    expect(streamStop.isSlabFreed).toBe(false); // Waiting for fade-out confirmation!

    await pumpAudioFrames(audio, kernel, outL, outR, 20);
    expect(streamStop.isSlabFreed).toBe(true);
    expect(streamUnload.isSlabFreed).toBe(true);
    expect(audio.host.uploader.getSlabStats().usedBytes).toBe(0);

    const endTelem = audio.readTelemetry();
    expect(endTelem.underrunCount).toBe(0);
    await audio.dispose();
  }, 15_000);

  it('decodes WebCodecs AudioDecoder Opus packets into PCM_I16 ping-pong slabs and applies MixSnapshotManager transitions', async () => {
    const g = globalThis as Record<string, unknown>;
    const origAudioDecoder = g.AudioDecoder;
    const origEncodedChunk = g.EncodedAudioChunk;
    cleanups.push(() => {
      g.AudioDecoder = origAudioDecoder;
      g.EncodedAudioChunk = origEncodedChunk;
    });

    g.EncodedAudioChunk = class MockEncodedAudioChunk {
      public readonly timestamp: number;
      public readonly data: Uint8Array;
      public constructor(init: { timestamp: number; data: AllowSharedBufferSource }) {
        this.timestamp = init.timestamp;
        this.data = init.data instanceof Uint8Array ? init.data : new Uint8Array(init.data as ArrayBuffer);
      }
    };
    g.AudioDecoder = class MockAudioDecoder {
      public static async isConfigSupported() {
        return { supported: true };
      }
      public state = 'configured';
      private readonly output: (d: unknown) => void;
      public constructor(init: { output: (d: unknown) => void }) {
        this.output = init.output;
      }
      public configure() {}
      public decode() {
        const frames = 960; // 20 ms Opus packet @ 48 kHz
        const pcmL = new Float32Array(frames);
        const pcmR = new Float32Array(frames);
        for (let i = 0; i < frames; i++) {
          pcmL[i] = 0.5 * Math.sin((2 * Math.PI * 1000 * i) / 48_000);
          pcmR[i] = pcmL[i]!;
        }
        this.output({
          numberOfFrames: frames,
          numberOfChannels: 2,
          sampleRate: 48_000,
          format: 'f32-planar',
          copyTo(dst: Float32Array, opts: { planeIndex: number }) {
            dst.set(opts.planeIndex === 0 ? pcmL : pcmR);
          },
          close() {},
        });
      }
      public async flush() {}
      public close() {
        this.state = 'closed';
      }
    };

    const { kernel } = installMockWebAudio('running');
    const wasmBytes = new Uint8Array(readFileSync(FULL_WASM_PATH));
    const audio = await createSpatialAudio({
      profile: 'full',
      wasmUrl: wasmBytes,
      autoUnlock: false,
    });

    const opusStream = await audio.stream(
      {
        codec: 'opus',
        sampleRateHz: 48_000,
        channels: 2,
        packets: Array.from({ length: 4 }, (_, idx) => ({
          data: new Uint8Array([0xfc, idx]),
          timestampUs: idx * 20_000,
          durationUs: 20_000,
        })),
      },
      { bus: 'dialogue', spatial3d: false, chunkFrames: 1920 },
    );

    const outL = new Float32Array(128);
    const outR = new Float32Array(128);
    audio.update(1 / 60);
    await flushMessages(3);
    kernel.processQuantum(outL, outR, MOCK_QUANTUM_ELAPSED_US);
    kernel.processQuantum(outL, outR, MOCK_QUANTUM_ELAPSED_US);
    await flushMessages(3);
    const peakOpus = outL.reduce((m, x) => Math.max(m, Math.abs(x)), 0);
    expect(peakOpus).toBeGreaterThan(0.05);
    opusStream.unload();
    await pumpAudioFrames(audio, kernel, outL, outR, 20);
    expect(opusStream.isSlabFreed).toBe(true);

    // MixSnapshotManager transitions: additive bus dB + per-bus LPF (16..=20) + reverb override
    const hfFrames = 4096;
    const hfPcm = new Int16Array(hfFrames);
    for (let i = 0; i < hfFrames; i++) {
      hfPcm[i] = Math.round(0.45 * Math.sin((2 * Math.PI * 6_000 * i) / 48_000) * 32767);
    }
    const hfAsset = await audio.load({ pcmData: hfPcm, channels: 1, sampleRateHz: 48_000 });
    const hfVoice = audio.play(hfAsset, { bus: 'combat', loop: true, spatial3d: false });
    audio.update(1 / 60);
    await flushMessages(2);
    for (let q = 0; q < 4; q++) kernel.processQuantum(outL, outR, MOCK_QUANTUM_ELAPSED_US);
    const rmsOpen = Math.sqrt(outL.reduce((s, x) => s + x * x, 0) / outL.length);

    audio.snapshots.push(
      'paused',
      {
        buses: {
          combat: { gainDb: -6, lpfHz: 200 },
          music: { gainDb: -12 },
        },
        reverb: { rt60Dc: 3.6, returnGain: 1.5 },
        priority: 10,
      },
      100,
    );
    audio.update(0.05);
    expect(audio.snapshots.getWeight('paused')).toBeCloseTo(0.5, 4);
    expect(audio.snapshots.getBusDbOffset('music')).toBeCloseTo(-6, 3);
    expect(audio.snapshots.getBusLpfHz('combat')).toBeCloseTo(2000, 1); // log2 geometric midpoint of 20_000 -> 200

    audio.update(0.06);
    expect(audio.snapshots.getWeight('paused')).toBeCloseTo(1, 4);
    expect(audio.snapshots.getBusLpfHz('combat')).toBeCloseTo(200, 1);
    await flushMessages(3);
    for (let q = 0; q < 10; q++) kernel.processQuantum(outL, outR, MOCK_QUANTUM_ELAPSED_US);
    const rmsFiltered = Math.sqrt(outL.reduce((s, x) => s + x * x, 0) / outL.length);
    // -6 dB bus attenuation + 12 dB/oct Cytomic LPF @ 200 Hz on 6 kHz tone -> massive attenuation!
    expect(rmsFiltered).toBeLessThan(rmsOpen * 0.1);

    audio.snapshots.pop('paused', 50);
    audio.update(0.06);
    expect(audio.snapshots.count).toBe(0);
    expect(audio.snapshots.getBusDbOffset('combat')).toBe(0);
    expect(audio.snapshots.getBusLpfHz('combat')).toBe(20_000);
    await flushMessages(3);
    for (let q = 0; q < 10; q++) kernel.processQuantum(outL, outR, MOCK_QUANTUM_ELAPSED_US);
    const rmsRestored = Math.sqrt(outL.reduce((s, x) => s + x * x, 0) / outL.length);
    expect(rmsRestored).toBeGreaterThan(rmsOpen * 0.75);

    hfVoice.stop(0);
    audio.unload(hfAsset);
    await audio.dispose();
  });

  it('defers AudioStream freeSlab across in-flight background refills, resolves ended on refill failure, and keeps worker onmessage intact', async () => {
    // 1. Importing @gerry-engine/audio inside a DedicatedWorkerGlobalScope-like environment must not overwrite globalThis.onmessage
    const g = globalThis as Record<string, unknown>;
    const origPost = g.postMessage;
    const origOnMsg = g.onmessage;
    const sentinelHandler = () => {};
    cleanups.push(() => {
      g.postMessage = origPost;
      g.onmessage = origOnMsg;
    });
    g.postMessage = () => {};
    g.onmessage = sentinelHandler;
    await import(`../src/index?workerCheck=${Date.now()}`);
    expect(g.onmessage).toBe(sentinelHandler);
    g.postMessage = origPost;
    g.onmessage = origOnMsg;

    const { kernel } = installMockWebAudio('running');
    const wasmBytes = new Uint8Array(readFileSync(FULL_WASM_PATH));
    const audio = await createSpatialAudio({
      profile: 'full',
      wasmUrl: wasmBytes,
      autoUnlock: false,
    });

    const gabBytes = buildMinimalGabBank('delayed_stream', 86_400); // 1.8 s
    let resolveDelayedRead: ((bytes: Uint8Array) => void) | null = null;
    let rejectDelayedRead: ((err: Error) => void) | null = null;
    let readCalls = 0;

    // 2. Custom range reader where Chunk 1 read hangs until manually resolved while stop() is called mid-refill
    const streamDelayedStop = await audio.stream(
      {
        totalBytes: gabBytes.byteLength,
        readRange(start, end) {
          readCalls++;
          const slice = gabBytes.subarray(start, end);
          // Initial header probes + Chunk 0 resolve immediately; Chunk 1 range read hangs!
          if (readCalls >= 3 && start > GAB_HEADER_BYTES + GAB_ENTRY_BYTES + 100) {
            return new Promise<Uint8Array>((res) => {
              resolveDelayedRead = () => res(slice);
            });
          }
          return slice;
        },
      },
      { bus: 'music', spatial3d: false, chunkFrames: 43_200 },
    );

    const outL = new Float32Array(128);
    const outR = new Float32Array(128);
    // Step once to enter < 1.0s watermark and trigger background refill (`refillInFlight === true`)
    audio.update(0.05);
    await flushMessages(2);
    kernel.processQuantum(outL, outR, MOCK_QUANTUM_ELAPSED_US);
    await flushMessages(2);
    expect(resolveDelayedRead).not.toBeNull();

    // Stop mid-refill: must NOT throw "overlaps an in-flight upload" or free slab early!
    expect(() => streamDelayedStop.stop(16)).not.toThrow();
    await pumpAudioFrames(audio, kernel, outL, outR, 18);
    expect(streamDelayedStop.isSlabFreed).toBe(false); // Still waiting for in-flight readRange/upload!

    // Now unblock the delayed read -> cleanup finishes cleanly and resolves `ended`
    resolveDelayedRead!(new Uint8Array(0));
    await expect(streamDelayedStop.ended).resolves.toBe('stopped');
    expect(streamDelayedStop.isSlabFreed).toBe(true);
    expect(audio.host.uploader.getSlabStats().usedBytes).toBe(0);

    // 3. Rejecting refill when Chunk 0 finishes (`waitingForStagedPlay && activeVoiceId === 0`) resolves ended & frees slab
    let errCalls = 0;
    const shortGab = buildMinimalGabBank('short_fail_stream', 43_200);
    const streamErrorEof = await audio.stream(
      {
        totalBytes: shortGab.byteLength,
        readRange(start, end) {
          errCalls++;
          if (errCalls >= 3 && start > GAB_HEADER_BYTES + GAB_ENTRY_BYTES + 100) {
            return new Promise<Uint8Array>((_res, rej) => {
              rejectDelayedRead = rej;
            });
          }
          return shortGab.subarray(start, end);
        },
      },
      { bus: 'music', spatial3d: false, chunkFrames: 2_400 }, // 50 ms chunk 0 so it ends quickly
    );

    audio.update(0.01);
    await flushMessages(2);
    // Drain the 50 ms Chunk 0 while Chunk 1 read is pending -> activeVoiceId becomes 0, waitingForStagedPlay = true
    await pumpAudioFrames(audio, kernel, outL, outR, 36, 128 / 48_000);
    expect(rejectDelayedRead).not.toBeNull();
    rejectDelayedRead!(new Error('Simulated network failure'));
    await expect(streamErrorEof.ended).resolves.toBe('eof');
    expect(streamErrorEof.isSlabFreed).toBe(true);
    expect(audio.host.uploader.getSlabStats().usedBytes).toBe(0);

    // 4. MixSnapshotManager + external AudioBuses / ReverbZoneManager mutations must never get stuck on pop()
    const sentPackets: number[] = [];
    const origEnqueue = audio.host.transport.enqueuePacketWords.bind(audio.host.transport);
    audio.host.transport.enqueuePacketWords = (words, off) => {
      const w0 = words[off ?? 0]! >>> 0;
      if ((w0 & 0xff) === 6) {
        sentPackets.push((w0 >>> 8) & 0xff); // AudioBusId
      }
      return origEnqueue(words, off);
    };

    audio.snapshots.push(
      'quiet',
      { buses: { combat: { gainDb: -12 } }, reverb: { rt60Dc: 3.5 }, priority: 5 },
      0,
    );
    audio.update(0.016);
    sentPackets.length = 0;

    // External bus & reverb changes while snapshot active
    audio.buses.setGain('combat', 0.5);
    audio.setReverb({ rt60Dc: 2.0 }, 0);
    sentPackets.length = 0;

    audio.snapshots.pop('quiet', 0);
    audio.update(0.016);
    // Pop MUST emit SetBusGain for Combat restoring true un-snapshot user gain (0.5) and restore reverb
    expect(sentPackets).toContain(2); // AudioBusId.Combat
    expect(audio.buses.getGain('combat')).toBeCloseTo(0.5, 4);
    expect(audio.buses.getEffectiveGain('combat')).toBeCloseTo(0.5, 4);
    expect(audio.reverbZones.currentConfig.rt60Dc).toBeCloseTo(2.0, 3);

    await audio.dispose();
  });
});
