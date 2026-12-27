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

async function flushMessages(turns = 8): Promise<void> {
  for (let i = 0; i < turns; i++) {
    await new Promise<void>((r) => setTimeout(r, 4));
  }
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
      kernel.processQuantum(outL, outR);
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
});
