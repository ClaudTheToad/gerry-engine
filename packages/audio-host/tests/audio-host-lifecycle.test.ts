import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { MessageChannel } from 'node:worker_threads';
import { beforeAll, describe, expect, it, vi } from 'vitest';

import {
  AUDIO_PACKET_BYTE_OFFSETS,
  AUDIO_PARAM_BUS_LPF_HZ_BASE,
  AUDIO_PARAM_REVERB_RETURN_GAIN,
  AUDIO_PITCH_Q4_12_ONE,
  AUDIO_SPSC_CAPACITY,
  AUDIO_SPSC_MAGIC,
  AUDIO_SPSC_TOTAL_BYTES,
  AUDIO_SPSC_U32_INDEX,
  AUDIO_TRANSFER_ABI_MAJOR_SHIFT,
  AUDIO_TRANSFER_BATCH_BYTE_OFFSETS,
  AUDIO_TRANSFER_BATCH_CAPACITY,
  AUDIO_TRANSFER_BATCH_TOTAL_BYTES,
  AUDIO_TRANSFER_POOL_BUFFERS,
  AUDIO_VOICE_ENDED_RING_CAPACITY,
  AUDIO_WASM_MEMORY_PAGES,
  AudioBusId,
  AudioOpcode,
  AudioReverbPreset,
  DSP_ABI_LAYOUT_HASH_HI,
  DSP_ABI_LAYOUT_HASH_LO,
  DSP_ABI_VERSION,
  packAudioGainQ2_14,
  packAudioPitchQ4_12,
  unpackAudioGainQ2_14,
  unpackAudioPitchQ4_12,
} from '../src/abi.generated';
import * as AudioHostAbiGenerated from '../src/abi.generated';
import {
  AudioEngineHost,
  AudioPacketScratchEncoder,
  BuiltinProceduralAssetId,
  ENGINE_AUDIO_WORKLET_PROCESSOR_NAME,
  EngineAudioWorkletKernel,
  PcmBankUploader,
  SabSpscAudioTransport,
  TransferablePoolAudioTransport,
  instantiateAudioDspSync,
  isSabHostSuspended,
  validateAudioSpscRingSab,
  type TransferableMessagePortLike,
} from '../src/index';

const WASM_PATH = resolve(import.meta.dirname, '../../abi/wasm/gerry_audio_dsp.wasm');

async function flushMicrotasks(turns = 8): Promise<void> {
  for (let i = 0; i < turns; i++) {
    await new Promise((r) => setImmediate(r));
  }
}

/**
 * Encodes an unsigned LEB128 integer into `out`.
 */
function pushUleb(out: number[], value: number): void {
  let v = value >>> 0;
  do {
    let byte = v & 0x7f;
    v >>>= 7;
    if (v !== 0) byte |= 0x80;
    out.push(byte);
  } while (v !== 0);
}

/**
 * Encodes a signed LEB128 i32 integer into `out`.
 */
function pushSleb(out: number[], value: number): void {
  let v = value | 0;
  let more = true;
  while (more) {
    let byte = v & 0x7f;
    v >>= 7;
    if ((v === 0 && (byte & 0x40) === 0) || (v === -1 && (byte & 0x40) !== 0)) {
      more = false;
    } else {
      byte |= 0x80;
    }
    out.push(byte);
  }
}

function pushSection(out: number[], id: number, payload: number[]): void {
  out.push(id);
  pushUleb(out, payload.length);
  out.push(...payload);
}

function encodeAscii(str: string): number[] {
  const bytes: number[] = [];
  pushUleb(bytes, str.length);
  for (let i = 0; i < str.length; i++) {
    bytes.push(str.charCodeAt(i));
  }
  return bytes;
}

/**
 * Builds a minimal valid Wasm module exporting a 1024-page (64 MiB) memory and configurable
 * DSP ABI functions so `instantiateAudioDspSync` slab validation can be tested deterministically.
 */
function buildSyntheticDspWasm(opts: {
  includeSlabPtr?: boolean;
  includeAbiVersion?: boolean;
  includeLayoutHash?: boolean;
  abiVersion?: number;
  layoutHashLo?: number;
  layoutHashHi?: number;
  slabPtr?: number;
  slabCap?: number;
  userOffset?: number;
}): WebAssembly.Module {
  const includeSlabPtr = opts.includeSlabPtr ?? true;
  const includeAbiVersion = opts.includeAbiVersion ?? true;
  const includeLayoutHash = opts.includeLayoutHash ?? true;
  const abiVersion = opts.abiVersion ?? DSP_ABI_VERSION;
  const layoutHashLo = opts.layoutHashLo ?? DSP_ABI_LAYOUT_HASH_LO;
  const layoutHashHi = opts.layoutHashHi ?? DSP_ABI_LAYOUT_HASH_HI;
  const slabPtr = opts.slabPtr ?? 65_536;
  const slabCap = opts.slabCap ?? 1024 * 1024;
  const userOffset = opts.userOffset ?? 65_536;

  const out: number[] = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];

  // Type section: 0: (i32)->(), 1: ()->i32
  const typeSec: number[] = [2, 0x60, 1, 0x7f, 0, 0x60, 0, 1, 0x7f];
  pushSection(out, 1, typeSec);

  // Functions:
  // 0: dsp_init(i32) -> ()          [type 0]
  // 1: dsp_process_quantum(i32)->() [type 0]
  // 2: const0 ()->i32 (inbox/telem/outL/outR/active) [type 1]
  // 3: dsp_slab_ptr ()->i32         [type 1]
  // 4: dsp_slab_capacity_bytes      [type 1]
  // 5: dsp_user_slab_offset         [type 1]
  // 6: dsp_abi_version              [type 1]
  // 7: dsp_abi_layout_hash_lo       [type 1]
  // 8: dsp_abi_layout_hash_hi       [type 1]
  pushSection(out, 3, [9, 0, 0, 1, 1, 1, 1, 1, 1, 1]);

  // Memory section: 1 memory, min=max=AUDIO_WASM_MEMORY_PAGES (1024 pages = 64 MiB)
  const memSec: number[] = [1, 0x01];
  pushUleb(memSec, AUDIO_WASM_MEMORY_PAGES);
  pushUleb(memSec, AUDIO_WASM_MEMORY_PAGES);
  pushSection(out, 5, memSec);

  // Export section
  const exportsList: Array<{ name: string; kind: number; idx: number }> = [
    { name: 'memory', kind: 0x02, idx: 0 },
    { name: 'dsp_init', kind: 0x00, idx: 0 },
    { name: 'dsp_process_quantum', kind: 0x00, idx: 1 },
    { name: 'dsp_inbox_ptr', kind: 0x00, idx: 2 },
    { name: 'dsp_telemetry_ptr', kind: 0x00, idx: 2 },
    { name: 'dsp_out_l_ptr', kind: 0x00, idx: 2 },
    { name: 'dsp_out_r_ptr', kind: 0x00, idx: 2 },
    { name: 'dsp_active_voice_count', kind: 0x00, idx: 2 },
    { name: 'dsp_slab_capacity_bytes', kind: 0x00, idx: 4 },
    { name: 'dsp_user_slab_offset', kind: 0x00, idx: 5 },
  ];
  if (includeSlabPtr) {
    exportsList.push({ name: 'dsp_slab_ptr', kind: 0x00, idx: 3 });
  }
  if (includeAbiVersion) {
    exportsList.push({ name: 'dsp_abi_version', kind: 0x00, idx: 6 });
  }
  if (includeLayoutHash) {
    exportsList.push({ name: 'dsp_abi_layout_hash_lo', kind: 0x00, idx: 7 });
    exportsList.push({ name: 'dsp_abi_layout_hash_hi', kind: 0x00, idx: 8 });
  }
  const expSec: number[] = [];
  pushUleb(expSec, exportsList.length);
  for (const e of exportsList) {
    expSec.push(...encodeAscii(e.name), e.kind);
    pushUleb(expSec, e.idx);
  }
  pushSection(out, 7, expSec);

  // Code section
  const makeConstBody = (val: number): number[] => {
    const body = [0x00, 0x41];
    pushSleb(body, val);
    body.push(0x0b);
    const wrapped: number[] = [];
    pushUleb(wrapped, body.length);
    wrapped.push(...body);
    return wrapped;
  };
  const emptyBody = [2, 0x00, 0x0b];
  const codeSec: number[] = [
    9,
    ...emptyBody,
    ...emptyBody,
    ...makeConstBody(0),
    ...makeConstBody(slabPtr),
    ...makeConstBody(slabCap),
    ...makeConstBody(userOffset),
    ...makeConstBody(abiVersion),
    ...makeConstBody(layoutHashLo),
    ...makeConstBody(layoutHashHi),
  ];
  pushSection(out, 10, codeSec);

  return new WebAssembly.Module(new Uint8Array(out));
}

describe('Audio Host Phase 2 — Lifecycle, Coalescing, Mode B Burst, Worklet Entry & Slab Guards', () => {
  let wasmBytes: Uint8Array;
  let dspModule: WebAssembly.Module;

  beforeAll(async () => {
    wasmBytes = new Uint8Array(readFileSync(WASM_PATH));
    dspModule = await WebAssembly.compile(wasmBytes);
  });

  it('worklet-entry.ts prefers authoritative global sampleRate, processes stereo/mono/empty outputs, and closes port on SHUTDOWN', async () => {
    const g = globalThis as Record<string, unknown>;
    const origProcessor = g.AudioWorkletProcessor;
    const origRegister = g.registerProcessor;
    const origSampleRate = g.sampleRate;

    // Reference userSlabOffset at 48 kHz vs 96 kHz from real Wasm DSP
    const ref48 = new EngineAudioWorkletKernel().initFromModule(dspModule, 48_000, null);
    const ref96 = new EngineAudioWorkletKernel().initFromModule(dspModule, 96_000, null);
    expect(ref96.dsp_user_slab_offset()).toBeGreaterThan(ref48.dsp_user_slab_offset());

    let registeredName = '';
    let RegisteredCtor:
      | (new () => {
          port: {
            onmessage: ((ev: { data: unknown }) => void) | null;
            postMessage: (msg: unknown) => void;
            close: () => void;
            closed: boolean;
          };
          process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean;
        })
      | null = null;
    const posted: unknown[] = [];

    try {
      class MockAudioWorkletProcessor {
        public port = {
          closed: false,
          onmessage: null as ((ev: { data: unknown }) => void) | null,
          postMessage: (msg: unknown) => {
            posted.push(msg);
          },
          close() {
            this.closed = true;
          },
        };
      }

      g.AudioWorkletProcessor = MockAudioWorkletProcessor;
      g.sampleRate = 96_000;
      g.registerProcessor = (name: string, ctor: typeof RegisteredCtor) => {
        registeredName = name;
        RegisteredCtor = ctor;
      };

      vi.resetModules();
      await import('../src/worklet-entry');

      expect(registeredName).toBe(ENGINE_AUDIO_WORKLET_PROCESSOR_NAME);
      expect(RegisteredCtor).not.toBeNull();

      const proc = new RegisteredCtor!();
      // Pass mismatched msg.sampleRate=48_000 — global sampleRate=96_000 must win!
      const initPayload = {
        type: 'INIT_DSP',
        dspModule,
        sampleRate: 48_000,
        ringSab: null,
      };
      proc.port.onmessage?.({ data: initPayload });
      // Must NOT mutate caller's payload object
      expect(initPayload.sampleRate).toBe(48_000);

      const ready = posted.find(
        (m): m is { type: 'DSP_READY'; userSlabOffset: number; slabCapacityBytes: number } =>
          typeof m === 'object' && m !== null && (m as { type?: string }).type === 'DSP_READY',
      );
      expect(ready).toBeDefined();
      expect(ready!.userSlabOffset).toBe(ref96.dsp_user_slab_offset());

      // Stereo, mono, and empty/sparse output channels all process safely
      const outL = new Float32Array(128);
      const outR = new Float32Array(128);
      expect(proc.process([], [[outL, outR]])).toBe(true);
      expect(proc.process([], [[outL]])).toBe(true);
      expect(proc.process([], [[]])).toBe(true);
      expect(proc.process([], [[undefined as unknown as Float32Array]])).toBe(true);

      // SHUTDOWN detaches onmessage, closes port, and causes process() to return false
      proc.port.onmessage?.({ data: { type: 'SHUTDOWN' } });
      expect(proc.port.onmessage).toBeNull();
      expect(proc.port.closed).toBe(true);
      expect(proc.process([], [[outL, outR]])).toBe(false);
    } finally {
      if (origProcessor === undefined) delete g.AudioWorkletProcessor;
      else g.AudioWorkletProcessor = origProcessor;
      if (origRegister === undefined) delete g.registerProcessor;
      else g.registerProcessor = origRegister;
      if (origSampleRate === undefined) delete g.sampleRate;
      else g.sampleRate = origSampleRate;
    }
  });

  it('coalesces StopVoice floods while suspended, kills superseded pre-suspend loops, and retries backpressured Mode A & Mode B replays with zero drops', () => {
    const enc = new AudioPacketScratchEncoder();

    // --- 1. StopVoice flood + non-looping retrigger cancels pre-suspend looping voice ---
    const sab = new SabSpscAudioTransport();
    const kernel = new EngineAudioWorkletKernel();
    kernel.initFromModule(dspModule, 48_000, sab.sharedRingBuffer);

    // Start a pre-suspend looping voice on id=500
    expect(
      sab.enqueuePacketWords(
        enc.encodePlayVoice({
          voiceId: 500,
          assetId: BuiltinProceduralAssetId.CombatMusicStem,
          busId: AudioBusId.Music,
          priorityTier: 2,
          looping: true,
          spatial3d: false,
          gain: 0.8,
        }),
      ),
    ).toBe(true);
    expect(sab.flush(1)).toBe(1);
    const outL = new Float32Array(128);
    const outR = new Float32Array(128);
    kernel.processQuantum(outL, outR);
    expect(sab.readTelemetry().activeVoices).toBe(1);

    // Suspend -> flood 500 StopVoices + 200 transient one-shots + non-looping PlayVoice(500)
    sab.setSuspended(true);
    for (let i = 0; i < 500; i++) {
      expect(sab.enqueuePacketWords(enc.encodeStopVoice(600 + (i % 80), 0))).toBe(false);
    }
    for (let i = 0; i < 200; i++) {
      expect(
        sab.enqueuePacketWords(
          enc.encodePlayVoice({
            voiceId: 1000 + (i % 64),
            assetId: BuiltinProceduralAssetId.RifleShot,
            busId: AudioBusId.Combat,
            priorityTier: 3,
            looping: false,
          }),
        ),
      ).toBe(false);
    }
    // Non-looping PlayVoice on id=500 supersedes the pre-suspend loop on 500!
    expect(
      sab.enqueuePacketWords(
        enc.encodePlayVoice({
          voiceId: 500,
          assetId: BuiltinProceduralAssetId.RifleShot,
          busId: AudioBusId.Combat,
          priorityTier: 3,
          looping: false,
        }),
      ),
    ).toBe(false);
    // Zero packets leaked to SPSC ring while suspended!
    expect(sab.flush(2)).toBe(0);
    expect(sab.readTelemetry().droppedPackets).toBe(0);

    // Resume -> bounded coalesced stops replay (including synthetic StopVoice(500)), zero zombie loop!
    sab.setSuspended(false);
    for (let q = 0; q < 16; q++) {
      kernel.processQuantum(outL, outR);
    }
    expect(sab.readTelemetry().activeVoices).toBe(0);
    expect(sab.readTelemetry().droppedPackets).toBe(0);

    // --- 2. Mode A SPSC backpressure retry during resume ---
    const fullSab = new SabSpscAudioTransport();
    const fullKernel = new EngineAudioWorkletKernel();
    fullKernel.initFromModule(dspModule, 48_000, fullSab.sharedRingBuffer);
    const nopWords = new Uint32Array(8);
    for (let i = 0; i < AUDIO_SPSC_CAPACITY; i++) {
      expect(fullSab.enqueuePacketWords(nopWords)).toBe(true);
    }
    expect(fullSab.flush(1)).toBe(AUDIO_SPSC_CAPACITY);

    // Suspend while ring is 100% full, coalesce 5 state entries
    fullSab.setSuspended(true);
    fullSab.enqueuePacketWords(enc.encodeSetListenerPos(1, 2, 3, 10));
    fullSab.enqueuePacketWords(enc.encodeSetListenerRot(0, 0, 0, 1, 10));
    fullSab.enqueuePacketWords(enc.encodeSetBusGain(AudioBusId.Music, 0.75));
    fullSab.enqueuePacketWords(enc.encodeStopVoice(999, 0));
    fullSab.enqueuePacketWords(
      enc.encodePlayVoice({
        voiceId: 777,
        assetId: BuiltinProceduralAssetId.CombatMusicStem,
        busId: AudioBusId.Music,
        priorityTier: 2,
        looping: true,
        spatial3d: false,
        gain: 0.8,
      }),
    );

    // Resume while ring is STILL completely full -> replay hits backpressure without dropping!
    fullSab.setSuspended(false);
    expect(fullSab.readTelemetry().droppedPackets).toBe(0);

    // Drain the 2,048 NOPs in worklet (8 quanta × 256/quantum), then flush retries remaining replay
    for (let q = 0; q < 8; q++) {
      fullKernel.processQuantum(outL, outR);
    }
    const retried = fullSab.flush(2);
    expect(retried).toBe(5);
    expect(fullSab.readTelemetry().droppedPackets).toBe(0);

    fullKernel.processQuantum(outL, outR);
    expect(fullSab.readTelemetry().activeVoices).toBe(1);

    // --- 3. Mode B backpressure retry on recycleReturnedBuffer ---
    const inFlight: ArrayBuffer[] = [];
    const deliveredOpcodes: number[] = [];
    const portState: { onmessage: ((ev: { data: unknown }) => void) | null } = {
      onmessage: null,
    };
    const mockPort: TransferableMessagePortLike = {
      postMessage: (msg: unknown) => {
        if (msg instanceof ArrayBuffer) {
          const u32 = new Uint32Array(msg);
          const count = u32[AUDIO_TRANSFER_BATCH_BYTE_OFFSETS.packetCount >>> 2]!;
          const base = AUDIO_TRANSFER_BATCH_BYTE_OFFSETS.packets >>> 2;
          for (let i = 0; i < count; i++) {
            deliveredOpcodes.push(u32[base + i * 8]! & 0xff);
          }
          inFlight.push(msg);
        }
      },
      get onmessage() {
        return portState.onmessage;
      },
      set onmessage(fn) {
        portState.onmessage = fn;
      },
    };
    const pool = new TransferablePoolAudioTransport(mockPort);

    // Exhaust all 4 pool buffers + fill 128-packet local staging buffer
    for (let b = 0; b < AUDIO_TRANSFER_POOL_BUFFERS; b++) {
      expect(pool.enqueuePacketWords(nopWords)).toBe(true);
      expect(pool.flush(b + 1)).toBe(1);
    }
    expect(pool.availableBuffers).toBe(0);
    for (let i = 0; i < AUDIO_TRANSFER_BATCH_CAPACITY; i++) {
      expect(pool.enqueuePacketWords(nopWords)).toBe(true);
    }
    expect(pool.pendingStagedCount).toBe(AUDIO_TRANSFER_BATCH_CAPACITY);

    // Suspend while pool=0 and staging=128/128, coalesce 4 packets, then resume under backpressure
    pool.setSuspended(true);
    pool.enqueuePacketWords(enc.encodeSetListenerPos(2, 3, 4, 20));
    pool.enqueuePacketWords(enc.encodeSetBusGain(AudioBusId.Combat, 0.9));
    pool.enqueuePacketWords(enc.encodeStopVoice(12, 0));
    pool.enqueuePacketWords(
      enc.encodePlayVoice({
        voiceId: 888,
        assetId: BuiltinProceduralAssetId.CombatMusicStem,
        busId: AudioBusId.Music,
        priorityTier: 2,
        looping: true,
        spatial3d: false,
      }),
    );
    pool.setSuspended(false);
    expect(pool.readTelemetry().droppedPackets).toBe(0);

    // Recycle buffers -> auto-drains staged batch first, then replays all 4 coalesced packets in order!
    deliveredOpcodes.length = 0;
    while (inFlight.length > 0 && deliveredOpcodes.length < AUDIO_TRANSFER_BATCH_CAPACITY + 4) {
      const returned = inFlight.shift()!;
      portState.onmessage?.({ data: returned });
    }
    expect(pool.readTelemetry().droppedPackets).toBe(0);
    expect(deliveredOpcodes.slice(-4)).toEqual([
      AudioOpcode.SetListenerPos,
      AudioOpcode.SetBusGain,
      AudioOpcode.StopVoice,
      AudioOpcode.PlayVoice,
    ]);
  });

  it('enforces single-writer AUDIO_HOST_FLAG_SUSPENDED on Mode A SAB so worker setSuspended never clobbers Main Thread authority', () => {
    const enc = new AudioPacketScratchEncoder();
    const hostTransport = new SabSpscAudioTransport();
    const sabU32 = new Uint32Array(hostTransport.sharedRingBuffer);

    hostTransport.setSuspended(true);
    hostTransport.detachProducer();
    expect(isSabHostSuspended(sabU32)).toBe(true);

    const workerTransport = new SabSpscAudioTransport(hostTransport.sharedRingBuffer);
    const kernel = new EngineAudioWorkletKernel();
    kernel.initFromModule(dspModule, 48_000, hostTransport.sharedRingBuffer);

    // Stale worker setSuspended(false) while Main Thread is suspended must NOT clear hostFlags!
    workerTransport.setSuspended(false);
    expect(isSabHostSuspended(sabU32)).toBe(true);
    expect(
      workerTransport.enqueuePacketWords(
        enc.encodePlayVoice({
          voiceId: 1,
          assetId: BuiltinProceduralAssetId.RifleShot,
          busId: AudioBusId.Combat,
          priorityTier: 3,
        }),
      ),
    ).toBe(false);

    // Main Thread resumes -> stale worker setSuspended(true) must NOT re-set hostFlags!
    hostTransport.setSuspended(false);
    expect(isSabHostSuspended(sabU32)).toBe(false);
    workerTransport.setSuspended(true);
    expect(isSabHostSuspended(sabU32)).toBe(false);

    // Worker packets flow immediately because authoritative SAB hostFlags is 0!
    expect(
      workerTransport.enqueuePacketWords(
        enc.encodePlayVoice({
          voiceId: 2,
          assetId: BuiltinProceduralAssetId.RifleShot,
          busId: AudioBusId.Combat,
          priorityTier: 3,
        }),
      ),
    ).toBe(true);
    expect(workerTransport.flush(1)).toBe(1);

    const outL = new Float32Array(128);
    const outR = new Float32Array(128);
    kernel.processQuantum(outL, outR);
    expect(hostTransport.readTelemetry().activeVoices).toBe(1);
  });

  it('absorbs full 512-packet Mode B burst (4x128) without drops and keeps Mode B telemetry heartbeat alive during FDN reverb tail decay', async () => {
    const enc = new AudioPacketScratchEncoder();
    const ch = new MessageChannel();
    const portProducer = ch.port1 as unknown as TransferableMessagePortLike;
    const portConsumer = ch.port2 as unknown as TransferableMessagePortLike;
    const pool = new TransferablePoolAudioTransport(portProducer, undefined, 2);
    const kernel = new EngineAudioWorkletKernel();
    const exp = kernel.initFromModule(dspModule, 48_000, null);
    kernel.attachControlPort(portConsumer);

    try {
      const nopWords = new Uint32Array(8);
      // Enqueue and flush all 4 × 128 = 512 packets BEFORE a single processQuantum() runs!
      for (let b = 0; b < 4; b++) {
        for (let i = 0; i < AUDIO_TRANSFER_BATCH_CAPACITY - 1; i++) {
          expect(pool.enqueuePacketWords(nopWords)).toBe(true);
        }
        expect(
          pool.enqueuePacketWords(
            enc.encodePlayVoice({
              voiceId: 10 + b,
              assetId: BuiltinProceduralAssetId.CombatMusicStem,
              busId: AudioBusId.Music,
              priorityTier: 2,
              looping: true,
              spatial3d: false,
              gain: 0.5,
            }),
          ),
        ).toBe(true);
        expect(pool.flush(b + 1)).toBe(AUDIO_TRANSFER_BATCH_CAPACITY);
      }
      await flushMicrotasks();

      // All 4 buffers returned immediately to pool (512 packets buffered in modeBQueue, 0 drops!)
      expect(pool.availableBuffers).toBe(AUDIO_TRANSFER_POOL_BUFFERS);
      expect(pool.readTelemetry().droppedPackets).toBe(0);

      const outL = new Float32Array(128);
      const outR = new Float32Array(128);
      // Quantum 1 drains first 256 packets (batches 0 & 1 -> 2 voices)
      kernel.processQuantum(outL, outR);
      // Quantum 2 drains remaining 256 packets (batches 2 & 3 -> 4 voices total!)
      kernel.processQuantum(outL, outR);
      expect(exp.dsp_active_voice_count()).toBe(4);

      // Now test Mode B reverb-tail telemetry heartbeat: stop the 4 dry voices, play 1 wet 3D shot, stop it
      for (let b = 0; b < 4; b++) {
        pool.enqueuePacketWords(enc.encodeStopVoice(10 + b, 0));
      }
      pool.enqueuePacketWords(
        enc.encodePlayVoice({
          voiceId: 99,
          assetId: BuiltinProceduralAssetId.Explosion,
          busId: AudioBusId.Combat,
          priorityTier: 4,
          posX: 0,
          posY: 0,
          posZ: -2,
          gain: 1.0,
          reverbSend: 1.0,
        }),
      );
      pool.flush(10);
      await flushMicrotasks();
      for (let q = 0; q < 12; q++) {
        kernel.processQuantum(outL, outR);
      }

      // Stop voice 99 while FDN reverb tail is still loud
      pool.enqueuePacketWords(enc.encodeStopVoice(99, 0));
      pool.flush(11);
      await flushMicrotasks();
      for (let q = 0; q < 8; q++) {
        kernel.processQuantum(outL, outR);
      }

      // Trigger quiet-frame probe -> should report activeVoices === 0 AND non-zero reverb peak!
      pool.flush(12);
      pool.flush(13);
      await flushMicrotasks();
      const midTail = pool.readTelemetry();
      expect(midTail.activeVoices).toBe(0);
      expect(Math.max(midTail.peakL, midTail.peakR)).toBeGreaterThan(1e-4);

      // Run ~4 seconds of silence so FDN reverb tail fully decays, then quiet-frame heartbeats MUST
      // still fire (not frozen!) and drop reported peakL/peakR below 1e-4!
      for (let q = 0; q < 1600; q++) {
        kernel.processQuantum(outL, outR);
      }
      pool.flush(14);
      pool.flush(15);
      await flushMicrotasks();
      const postDecay = pool.readTelemetry();
      expect(postDecay.activeVoices).toBe(0);
      expect(Math.max(postDecay.peakL, postDecay.peakR)).toBeLessThan(1e-4);
    } finally {
      pool.dispose();
      kernel.handleControlMessage({ type: 'SHUTDOWN' });
      ch.port1.close();
      ch.port2.close();
    }
  });

  it('detaches & closes both ports on SHUTDOWN (kernel & inline source), wires onmessageerror, and orders AudioEngineHost.close() cleanly', async () => {
    // --- 1. EngineAudioWorkletKernel SHUTDOWN detaches + closes both controlPort & assetPort ---
    const kernel = new EngineAudioWorkletKernel();
    let controlOffCalls = 0;
    let controlClosed = false;
    let assetOffCalls = 0;
    let assetClosed = false;
    const spyControl: TransferableMessagePortLike = {
      postMessage: () => {},
      on: () => {},
      off: () => {
        controlOffCalls++;
      },
      close: () => {
        controlClosed = true;
      },
    };
    const spyAsset: TransferableMessagePortLike = {
      postMessage: () => {},
      on: () => {},
      off: () => {
        assetOffCalls++;
      },
      close: () => {
        assetClosed = true;
      },
    };
    kernel.attachControlPort(spyControl);
    kernel.handleControlMessage({
      type: 'INIT_DSP',
      dspModule,
      sampleRate: 48_000,
      assetPort: spyAsset,
    });
    kernel.handleControlMessage({ type: 'SHUTDOWN' });
    expect(controlOffCalls).toBe(1);
    expect(controlClosed).toBe(true);
    expect(assetOffCalls).toBe(1);
    expect(assetClosed).toBe(true);

    // --- 2. EngineAudioWorkletKernel: wasmBytes INIT_DSP + SHUTDOWN closes both ports cleanly ---
    const directKernel = new EngineAudioWorkletKernel();
    const directPosted: unknown[] = [];
    const spyDirectCtrl: TransferableMessagePortLike = {
      postMessage: (m) => directPosted.push(m),
      close: () => {},
    };
    const directAssetPort: TransferableMessagePortLike & { closed: boolean } = {
      closed: false,
      postMessage: () => {},
      close() {
        this.closed = true;
      },
    };
    directKernel.attachControlPort(spyDirectCtrl);
    directKernel.handleControlMessage({
      type: 'INIT_DSP',
      wasmBytes: wasmBytes.slice().buffer,
      sampleRate: 96_000,
      assetPort: directAssetPort,
    });
    const ref96 = new EngineAudioWorkletKernel().initFromModule(dspModule, 96_000, null);
    const directReady = directPosted.find(
      (m): m is { type: 'DSP_READY'; userSlabOffset: number } =>
        typeof m === 'object' && m !== null && (m as { type?: string }).type === 'DSP_READY',
    );
    expect(directReady?.userSlabOffset).toBe(ref96.dsp_user_slab_offset());
    directKernel.handleControlMessage({ type: 'SHUTDOWN' });
    expect(directAssetPort.closed).toBe(true);
    expect(directKernel.isShutdown).toBe(true);

    // --- 3. AudioEngineHost: onmessageerror handling + SHUTDOWN -> await context.close() -> port.close() order ---
    const g = globalThis as Record<string, unknown>;
    const origAudioContext = g.AudioContext;
    const origAudioWorkletNode = g.AudioWorkletNode;
    const events: string[] = [];
    let capturedNode: FakeNode | null = null;
    const liveKernel = new EngineAudioWorkletKernel();

    class FakeContext {
      public state: AudioContextState = 'running';
      public sampleRate = 48_000;
      public destination = {};
      public onstatechange: (() => void) | null = null;
      public audioWorklet = {
        addModule: async () => {},
      };
      public async resume(): Promise<void> {}
      public async suspend(): Promise<void> {}
      public async close(): Promise<void> {
        events.push('context.close:start');
        await Promise.resolve();
        events.push('context.close:end');
        this.state = 'closed';
      }
    }

    class FakeNode {
      public onprocessorerror: ((ev: Event) => void) | null = null;
      public port = {
        onmessage: null as ((ev: { data: unknown }) => void) | null,
        onmessageerror: null as ((ev: Event) => void) | null,
        postMessage: (msg: unknown) => {
          if (typeof msg === 'object' && msg !== null && 'type' in msg) {
            const typed = msg as { type: string };
            if (typed.type === 'INIT_DSP') {
              liveKernel.attachControlPort({
                postMessage: (reply: unknown) => {
                  this.port.onmessage?.({ data: reply });
                },
              });
              // Omit assetPort so upload stays in-flight to verify onmessageerror aborts it!
              liveKernel.handleControlMessage({ ...typed, assetPort: undefined });
            } else if (typed.type === 'SHUTDOWN') {
              events.push('port.postMessage:SHUTDOWN');
              liveKernel.handleControlMessage(msg);
            }
          }
        },
        close: () => {
          events.push('port.close');
        },
      };
      public constructor() {
        capturedNode = this;
      }
      public connect(): void {}
      public disconnect(): void {
        events.push('node.disconnect');
      }
    }

    try {
      g.AudioContext = FakeContext;
      g.AudioWorkletNode = FakeNode;
      const runtimeErrors: Error[] = [];
      const host = await AudioEngineHost.create({
        wasmUrlOrSource: wasmBytes,
        workletModuleUrl: 'fake://worklet.js',
        readyTimeoutMs: 1_000,
        onProcessorError: (err) => runtimeErrors.push(err),
      });

      expect(capturedNode!.port.onmessageerror).not.toBeNull();
      const pendingUpload = host.uploader.uploadPcmAsset({
        assetId: 60,
        pcmData: new Float32Array(128),
        channels: 1,
        timeoutMs: 5_000,
      });
      await Promise.resolve();
      capturedNode!.port.onmessageerror?.({} as Event);
      await expect(pendingUpload).rejects.toThrow(/onmessageerror/);
      expect(runtimeErrors.length).toBe(1);
      expect(runtimeErrors[0]!.message).toContain('onmessageerror');

      await host.close();
      expect(capturedNode!.port.onmessageerror).toBeNull();
      expect(events).toEqual([
        'port.postMessage:SHUTDOWN',
        'node.disconnect',
        'context.close:start',
        'context.close:end',
        'port.close',
      ]);
    } finally {
      g.AudioContext = origAudioContext;
      g.AudioWorkletNode = origAudioWorkletNode;
    }
  });

  it('defaults fadeSamples=0, validates Wasm slab exports/alignment/bounds, guards PcmBankUploader ping-pong overlaps, and avoids 1ms coarse-timer false underruns at 192kHz', async () => {
    // --- 1. packets.ts default fadeSamples === 0 ---
    const enc = new AudioPacketScratchEncoder();
    enc.encodePlayVoice({
      voiceId: 42,
      assetId: 0,
      busId: AudioBusId.Combat,
      priorityTier: 3,
    });
    const dv = new DataView(enc.buffer);
    expect(dv.getUint16(AUDIO_PACKET_BYTE_OFFSETS.voiceFadeSamplesU16, true)).toBe(0);
    enc.encodeStopVoice(42);
    expect(dv.getUint16(AUDIO_PACKET_BYTE_OFFSETS.voiceFadeSamplesU16, true)).toBe(0);

    // --- 2. wasm-loader.ts slab export, alignment & bounds validation ---
    const validSynthetic = buildSyntheticDspWasm({
      includeSlabPtr: true,
      slabPtr: 65_536,
      slabCap: 1024 * 1024,
      userOffset: 65_536,
    });
    expect(() => instantiateAudioDspSync(validSynthetic)).not.toThrow();

    const missingSlabPtr = buildSyntheticDspWasm({ includeSlabPtr: false });
    expect(() => instantiateAudioDspSync(missingSlabPtr)).toThrow(/Missing mandatory C-ABI exports/);

    const misalignedSlab = buildSyntheticDspWasm({ slabPtr: 65_540 });
    expect(() => instantiateAudioDspSync(misalignedSlab)).toThrow(/Unaligned static buffer pointer/);

    const oobSlab = buildSyntheticDspWasm({
      slabPtr: 64 * 1024 * 1024 - 1024,
      slabCap: 4096,
      userOffset: 0,
    });
    expect(() => instantiateAudioDspSync(oobSlab)).toThrow(/Invalid sample slab bounds/);

    const missingAbi = buildSyntheticDspWasm({ includeAbiVersion: false });
    expect(() => instantiateAudioDspSync(missingAbi)).toThrow(/GE_ABI_MISMATCH/);

    const staleAbi = buildSyntheticDspWasm({ abiVersion: 0x0003_0000 });
    expect(() => instantiateAudioDspSync(staleAbi)).toThrow(/GE_ABI_MISMATCH/);

    const missingHash = buildSyntheticDspWasm({ includeLayoutHash: false });
    expect(() => instantiateAudioDspSync(missingHash)).toThrow(/GE_ABI_MISMATCH/);

    const badHash = buildSyntheticDspWasm({ layoutHashLo: DSP_ABI_LAYOUT_HASH_LO ^ 1 });
    expect(() => instantiateAudioDspSync(badHash)).toThrow(/GE_ABI_MISMATCH/);

    // Verify encodeSetParam writes expected opcode/paramId/valueF32/smoothMs
    enc.encodeSetParam({
      paramId: AUDIO_PARAM_REVERB_RETURN_GAIN,
      value: 0.75,
      smoothMs: 12.5,
    });
    expect(dv.getUint8(AUDIO_PACKET_BYTE_OFFSETS.opcode)).toBe(AudioOpcode.SetParam);
    expect(dv.getUint16(AUDIO_PACKET_BYTE_OFFSETS.paramId, true)).toBe(AUDIO_PARAM_REVERB_RETURN_GAIN);
    expect(dv.getFloat32(AUDIO_PACKET_BYTE_OFFSETS.paramValueF32, true)).toBeCloseTo(0.75, 5);
    expect(dv.getFloat32(AUDIO_PACKET_BYTE_OFFSETS.paramSmoothMs, true)).toBeCloseTo(12.5, 5);

    // --- 3. PcmBankUploader.allocatePingPongPair + concurrent overlap rejection ---
    const heldPages: Array<{ data: ArrayBuffer; resolveReturn: () => void }> = [];
    let uploaderOnMsg: ((ev: { data: unknown }) => void) | null = null;
    const controlledPort: TransferableMessagePortLike = {
      postMessage: (msg: unknown) => {
        if (msg instanceof ArrayBuffer) {
          heldPages.push({
            data: msg,
            resolveReturn: () => {
              const hdr = new Uint32Array(msg, 0, 16);
              hdr[4] = 1; // PCM_CHUNK_ACK_OK
              uploaderOnMsg?.({ data: msg });
            },
          });
        }
      },
      get onmessage() {
        return uploaderOnMsg;
      },
      set onmessage(fn) {
        uploaderOnMsg = fn;
      },
    };
    const uploader = new PcmBankUploader(controlledPort, 4_718_592);
    const [offsetA, offsetB] = uploader.allocatePingPongPair(8_192);
    expect(offsetA % 64).toBe(0);
    expect(offsetB % 64).toBe(0);
    expect(offsetB - offsetA).toBe(8_192);

    // Start upload into offsetA (held in-flight)
    const uploadA = uploader.uploadPcmAsset({
      assetId: 80,
      pcmData: new Float32Array(2_048), // 8,192 B
      channels: 1,
      targetSlabOffset: offsetA,
      timeoutMs: 5_000,
    });
    await Promise.resolve();

    // Concurrent overlapping upload into [offsetA + 64 .. offsetA + 1088) MUST reject with RangeError!
    await expect(
      uploader.uploadPcmAsset({
        assetId: 81,
        pcmData: new Float32Array(256),
        channels: 1,
        targetSlabOffset: offsetA + 64,
        timeoutMs: 5_000,
      }),
    ).rejects.toThrow(RangeError);

    // Concurrent non-overlapping ping-pong upload into offsetB MUST succeed!
    const uploadB = uploader.uploadPcmAsset({
      assetId: 82,
      pcmData: new Float32Array(2_048),
      channels: 1,
      targetSlabOffset: offsetB,
      timeoutMs: 5_000,
    });
    await Promise.resolve();

    // Return held buffers so both ping-pong uploads complete cleanly
    while (heldPages.length > 0) {
      heldPages.shift()!.resolveReturn();
    }
    const [resA, resB] = await Promise.all([uploadA, uploadB]);
    expect(resA.slabByteOffset).toBe(offsetA);
    expect(resB.slabByteOffset).toBe(offsetB);
    uploader.dispose();

    // --- 4. Coarsened 1ms timer at 192 kHz (budget = 666.7 us) produces 0 false underruns, real 3ms stall detected ---
    const sab192 = new SabSpscAudioTransport();
    const kernel192 = new EngineAudioWorkletKernel();
    kernel192.initFromModule(dspModule, 192_000, sab192.sharedRingBuffer);

    const outL = new Float32Array(128);
    const outR = new Float32Array(128);
    let fakeMs = 100;
    let callIdx = 0;
    const perfSpy = vi.spyOn(performance, 'now').mockImplementation(() => {
      // Simulate Firefox/Safari 1 ms coarsened timer: 4 quanta report 0 ms, 5th reports 1 ms (avg 200 us << 667 us budget)
      const q = Math.floor(callIdx / 2);
      const isEnd = callIdx % 2 === 1;
      callIdx++;
      if (isEnd && q % 5 === 4) {
        fakeMs += 1.0;
      }
      return fakeMs;
    });

    try {
      for (let q = 0; q < 20; q++) {
        kernel192.processQuantum(outL, outR);
      }
      expect(sab192.readTelemetry().underrunCount).toBe(0);

      // Now inject a genuine 3.0 ms single-quantum stall (>= 1500 us coarse floor) -> must count underrun!
      perfSpy.mockImplementation(() => {
        const isEnd = callIdx % 2 === 1;
        callIdx++;
        if (isEnd) fakeMs += 3.0;
        return fakeMs;
      });
      kernel192.processQuantum(outL, outR);
      expect(sab192.readTelemetry().underrunCount).toBeGreaterThanOrEqual(1);
    } finally {
      perfSpy.mockRestore();
    }

    // --- 5. Chromium AudioWorklet Date.now() fallback (no performance.now()): tolerates cold Quantum 0
    // startup & 3ms integer tick straddles, while catching severe single-quantum stalls & sustained overloads ---
    const origPerf = globalThis.performance;
    let fakeDateMs = 1_000;
    let dateCallIdx = 0;
    const dateNowSpy = vi.spyOn(Date, 'now');
    try {
      Object.defineProperty(globalThis, 'performance', {
        value: undefined,
        configurable: true,
        writable: true,
      });
      const sabDate = new SabSpscAudioTransport();
      const kernelDate = new EngineAudioWorkletKernel();
      kernelDate.initFromModule(dspModule, 48_000, sabDate.sharedRingBuffer);

      // Quantum 0 = 6ms cold JIT/64-voice burst, Quantum 1 = 4ms warmup, Quantum 5 = 3ms tick straddle -> 0 underruns!
      dateNowSpy.mockImplementation(() => {
        const q = Math.floor(dateCallIdx / 2);
        const isEnd = dateCallIdx % 2 === 1;
        dateCallIdx++;
        if (isEnd) {
          if (q === 0) fakeDateMs += 6;
          else if (q === 1) fakeDateMs += 4;
          else if (q === 5) fakeDateMs += 3;
        }
        return fakeDateMs;
      });
      for (let q = 0; q < 12; q++) {
        kernelDate.processQuantum(outL, outR);
      }
      expect(sabDate.readTelemetry().underrunCount).toBe(0);

      // Severe single-quantum 8ms stall (> 2× 2667 us budget) -> immediately counted!
      dateNowSpy.mockImplementation(() => {
        const isEnd = dateCallIdx % 2 === 1;
        dateCallIdx++;
        if (isEnd) fakeDateMs += 8;
        return fakeDateMs;
      });
      kernelDate.processQuantum(outL, outR);
      const afterSingleStall = sabDate.readTelemetry().underrunCount;
      expect(afterSingleStall).toBe(1);

      // Sustained 4ms/quantum overload across 8 quanta (rolling avg 4000 > 2667 us) -> caught cleanly!
      dateNowSpy.mockImplementation(() => {
        const isEnd = dateCallIdx % 2 === 1;
        dateCallIdx++;
        if (isEnd) fakeDateMs += 4;
        return fakeDateMs;
      });
      for (let q = 0; q < 8; q++) {
        kernelDate.processQuantum(outL, outR);
      }
      expect(sabDate.readTelemetry().underrunCount).toBeGreaterThan(afterSingleStall);
    } finally {
      dateNowSpy.mockRestore();
      Object.defineProperty(globalThis, 'performance', {
        value: origPerf,
        configurable: true,
        writable: true,
      });
    }
  });

  it('emits standalone src/abi.generated.ts with audio v4 constants, layout hash, extended telemetry & Q2.14/Q4.12 codecs', () => {
    expect(AudioHostAbiGenerated.GERRY_ABI_VERSION >>> 16).toBeGreaterThanOrEqual(3);
    expect(AudioHostAbiGenerated.DSP_ABI_VERSION).toBe(0x0004_0000);
    expect(AudioHostAbiGenerated.DSP_ABI_LAYOUT_HASH).not.toBe(0n);
    const recomposedHash =
      (BigInt(DSP_ABI_LAYOUT_HASH_HI >>> 0) << 32n) | BigInt(DSP_ABI_LAYOUT_HASH_LO >>> 0);
    expect(AudioHostAbiGenerated.DSP_ABI_LAYOUT_HASH).toBe(recomposedHash);
    expect(AUDIO_SPSC_TOTAL_BYTES).toBe(66_048);
    expect(AUDIO_TRANSFER_BATCH_TOTAL_BYTES).toBe(4_224);
    expect(AUDIO_VOICE_ENDED_RING_CAPACITY).toBe(32);
    expect(AUDIO_PARAM_BUS_LPF_HZ_BASE).toBe(16);
    expect(AudioHostAbiGenerated.AudioOpcode.SetParam).toBe(8);
    expect(AudioHostAbiGenerated.AudioOpcode.SetVoiceExt).toBe(9);
    expect(AudioHostAbiGenerated.AUDIO_OP_SET_VOICE_EXT).toBe(9);
    expect(AudioHostAbiGenerated.AUDIO_PARAM_DIST_MODEL).toBe(12);
    expect(AudioHostAbiGenerated.AUDIO_SPSC_BYTE_OFFSETS.dspAbiVersion).toBe(16);
    expect(AudioHostAbiGenerated.AUDIO_SPSC_BYTE_OFFSETS.layoutHashLo).toBe(20);
    expect(AudioHostAbiGenerated.AUDIO_SPSC_BYTE_OFFSETS.layoutHashHi).toBe(24);
    expect(AudioHostAbiGenerated.AUDIO_SPSC_BYTE_OFFSETS.sampleRateHz).toBe(28);
    expect(AudioHostAbiGenerated.AUDIO_SPSC_BYTE_OFFSETS.voiceEndedSeq).toBe(216);
    expect(AudioHostAbiGenerated.AUDIO_SPSC_BYTE_OFFSETS.lastEndedVoiceId).toBe(220);
    expect(AudioHostAbiGenerated.AUDIO_SPSC_BYTE_OFFSETS.voiceEndedRingPacked).toBe(224);
    expect(AudioHostAbiGenerated.AUDIO_SPSC_BYTE_OFFSETS.stolenVoicesCount).toBe(288);
    expect(AudioHostAbiGenerated.AUDIO_SPSC_BYTE_OFFSETS.overrunCount).toBe(292);
    expect(AudioHostAbiGenerated.AUDIO_SPSC_BYTE_OFFSETS.limiterGrQ16).toBe(296);
    expect(AudioHostAbiGenerated.AUDIO_SPSC_BYTE_OFFSETS.dspDroppedPackets).toBe(300);
    expect(AudioHostAbiGenerated.AUDIO_SPSC_BYTE_OFFSETS.reverbActiveFlag).toBe(304);
    expect(AudioHostAbiGenerated.AUDIO_TRANSFER_BATCH_BYTE_OFFSETS.voiceEndedSeq).toBe(40);
    expect(AudioHostAbiGenerated.AUDIO_TRANSFER_BATCH_BYTE_OFFSETS.lastEndedVoiceId).toBe(44);
    expect(AudioHostAbiGenerated.AUDIO_TRANSFER_BATCH_BYTE_OFFSETS.voiceEndedRingPacked).toBe(48);
    expect(AudioHostAbiGenerated.AUDIO_TRANSFER_BATCH_BYTE_OFFSETS.stolenVoicesCount).toBe(112);
    expect(AudioHostAbiGenerated.AUDIO_TRANSFER_BATCH_BYTE_OFFSETS.overrunCount).toBe(116);
    expect(AudioHostAbiGenerated.AUDIO_TRANSFER_BATCH_BYTE_OFFSETS.limiterGrQ16).toBe(120);
    expect(AudioHostAbiGenerated.AUDIO_TRANSFER_BATCH_BYTE_OFFSETS.dspDroppedPackets).toBe(124);
    expect(AudioHostAbiGenerated.AUDIO_PACKET_BYTE_OFFSETS.voiceGainQ2_14).toBe(20);
    expect(AudioHostAbiGenerated.AUDIO_PACKET_BYTE_OFFSETS.voicePitchQ4_12).toBe(22);
    expect(AudioHostAbiGenerated.AUDIO_PACKET_BYTE_OFFSETS.paramId).toBe(8);
    expect(AudioHostAbiGenerated.AUDIO_PACKET_BYTE_OFFSETS.paramValueU32).toBe(20);
    expect(AudioHostAbiGenerated.AUDIO_PACKET_BYTE_OFFSETS.voiceExtStartOffsetFrames).toBe(8);
    expect(AudioHostAbiGenerated.AUDIO_PACKET_BYTE_OFFSETS.voiceExtConeOuterCosSnorm16).toBe(30);
    const exportedKeys = new Set(Object.keys(AudioHostAbiGenerated));
    expect(exportedKeys.has('INPUT_FRAME_STATE_BYTES')).toBe(false);
    expect(exportedKeys.has('RENDER_FRAME_MAGIC')).toBe(false);
    expect(exportedKeys.has('GAME_CMD_MAGIC')).toBe(false);
    expect(exportedKeys.has('GCOL_MAGIC')).toBe(false);
    expect(exportedKeys.has('NAV_INFO_MAGIC')).toBe(false);
    expect(exportedKeys.has('SLICE_STATE_MAGIC')).toBe(false);
  });

  it('accepts external AudioContext/destination without closing it, defaults Mode B off-isolation, and fires onVoiceEnded in Mode A & B', async () => {
    const g = globalThis as Record<string, unknown>;
    const origCtx = g.AudioContext;
    const origNode = g.AudioWorkletNode;
    const origCrossOrigin = g.crossOriginIsolated;

    const liteWasmPath = resolve(import.meta.dirname, '../dist/gerry_audio_dsp.lite.wasm');
    const liteBytes = new Uint8Array(readFileSync(liteWasmPath));

    let foreignClosed = false;
    const customDestination = { label: 'custom-master-gain' } as unknown as AudioNode;
    let connectedTo: unknown = null;
    const listeners = new Map<string, Set<() => void>>();
    const externalContext = {
      state: 'running' as AudioContextState,
      sampleRate: 48_000,
      destination: { label: 'default-ctx-dest' } as unknown as AudioNode,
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
      close: vi.fn(async () => {
        foreignClosed = true;
      }),
      resume: vi.fn(async () => {}),
      suspend: vi.fn(async () => {}),
    } as unknown as AudioContext;

    const kernel = new EngineAudioWorkletKernel();
    const endedEvents: Array<{ voiceId: number; seq: number }> = [];

    class MockWorkletNode {
      public readonly port: TransferableMessagePortLike;
      public onprocessorerror: ((ev: Event) => void) | null = null;
      private readonly peerPort: TransferableMessagePortLike;

      public constructor() {
        const ch = new MessageChannel();
        ch.port1.start();
        ch.port2.start();
        this.port = ch.port1 as unknown as TransferableMessagePortLike;
        this.peerPort = ch.port2 as unknown as TransferableMessagePortLike;
        kernel.attachControlPort(this.peerPort);
      }
      public connect(target: unknown) {
        connectedTo = target;
      }
      public disconnect() {}
    }

    Object.defineProperty(g, 'crossOriginIsolated', {
      value: false,
      configurable: true,
      writable: true,
    });
    g.AudioContext = function () {
      throw new Error('AudioEngineHost must NOT construct AudioContext when context is provided');
    };
    g.AudioWorkletNode = MockWorkletNode;

    try {
      const host = await AudioEngineHost.create({
        context: externalContext,
        destination: customDestination,
        profile: 'lite',
        wasmUrlOrSource: liteBytes,
        onVoiceEnded: (voiceId, seq) => {
          endedEvents.push({ voiceId, seq });
        },
      });

      expect(host.ownsContext).toBe(false);
      expect(host.transport.mode).toBe('transferable-pool');
      expect(connectedTo).toBe(customDestination);
      expect(host.slabCapacityBytes).toBe(16 * 1024 * 1024);

      // Upload short 128-frame mono F32 sound into lite Wasm via Mode B and verify voiceEndedSeq!
      const pcm = new Float32Array(128).fill(0.25);
      const handle = await host.uploader.uploadPcmAsset({
        assetId: 10,
        pcmData: pcm,
        channels: 1,
        sampleRateHz: 48_000,
      });
      const pkt = host.encoder.encodePlayVoice({
        voiceId: 77,
        assetId: handle.assetId,
        busId: AudioBusId.Combat,
        priorityTier: 3,
        looping: false,
        spatial3d: false,
        gain: 1,
        fadeSamples: 8,
      });
      host.transport.enqueuePacketWords(pkt);
      host.transport.flush(1);

      await flushMicrotasks(8);
      const outL = new Float32Array(128);
      const outR = new Float32Array(128);
      for (let q = 0; q < 10; q++) {
        kernel.processQuantum(outL, outR);
      }
      // Flush heartbeat/probe to deliver telemetry back across Mode B port
      for (let t = 0; t < 20; t++) {
        host.transport.flush(t + 2);
        await flushMicrotasks(4);
      }
      const telem = host.readTelemetry();
      expect(telem.voiceEndedSeq).toBe(1);
      expect(telem.lastEndedVoiceId).toBe(77);
      expect(endedEvents).toEqual([{ voiceId: 77, seq: 1 }]);

      await host.dispose();
      expect(foreignClosed).toBe(false);
      expect((externalContext.close as ReturnType<typeof vi.fn>).mock.calls.length).toBe(0);
    } finally {
      Object.defineProperty(g, 'crossOriginIsolated', {
        value: origCrossOrigin,
        configurable: true,
        writable: true,
      });
      g.AudioContext = origCtx;
      g.AudioWorkletNode = origNode;
    }

    // Also verify Mode A SAB SPSC voiceEndedSeq propagation
    const sabTransport = new SabSpscAudioTransport();
    const sabKernel = new EngineAudioWorkletKernel();
    sabKernel.initFromModule(dspModule, 48_000, sabTransport.sharedRingBuffer);
    const enc = new AudioPacketScratchEncoder();
    const sabPlayWords = enc.encodePlayVoice({
      voiceId: 88,
      assetId: BuiltinProceduralAssetId.CriticalPing,
      busId: AudioBusId.Combat,
      priorityTier: 4,
      looping: false,
      spatial3d: false,
      gain: 1,
      fadeSamples: 8,
    });
    sabTransport.enqueuePacketWords(sabPlayWords);
    sabTransport.flush(1);
    const sabOutL = new Float32Array(128);
    const sabOutR = new Float32Array(128);
    sabKernel.processQuantum(sabOutL, sabOutR);
    const sabStopWords = enc.encodeStopVoice(88, 16);
    sabTransport.enqueuePacketWords(sabStopWords);
    sabTransport.flush(2);
    for (let q = 0; q < 6; q++) {
      sabKernel.processQuantum(sabOutL, sabOutR);
    }
    const sabTelem = sabTransport.readTelemetry();
    expect(sabTelem.voiceEndedSeq).toBe(1);
    expect(sabTelem.lastEndedVoiceId).toBe(88);

    // Verify dist/ ESM build outputs contain zero Vite ?worker&url query strings
    const distIndexJs = readFileSync(resolve(import.meta.dirname, '../dist/index.js'), 'utf8');
    const distWorkletJs = readFileSync(resolve(import.meta.dirname, '../dist/worklet-entry.js'), 'utf8');
    expect(distIndexJs).not.toContain('worker&url');
    expect(distWorkletJs).not.toContain('worker&url');
    expect(distIndexJs).toContain('worklet-entry.js');
  });

  it('coalesces free-list blocks across 100 load/unload cycles on 16 MiB lite slab with 0 B leaked and descriptive exhaustion RangeError', async () => {
    const liteWasmPath = resolve(import.meta.dirname, '../dist/gerry_audio_dsp.lite.wasm');
    const liteModule = await WebAssembly.compile(new Uint8Array(readFileSync(liteWasmPath)));
    const kernel = new EngineAudioWorkletKernel();
    const exp = kernel.initFromModule(liteModule, 48_000, null, 'lite');
    const assetCh = new MessageChannel();
    kernel.attachAssetPort(assetCh.port2 as unknown as TransferableMessagePortLike);
    const uploader = new PcmBankUploader(
      assetCh.port1 as unknown as TransferableMessagePortLike,
      exp.dsp_user_slab_offset(),
      exp.dsp_slab_capacity_bytes(),
    );

    try {
      const initialStats = uploader.getSlabStats();
      expect(initialStats.capacityBytes).toBe(16 * 1024 * 1024);
      expect(initialStats.usedBytes).toBe(0);
      expect(initialStats.freeBlockCount).toBe(1);
      expect(initialStats.fragmentationRatio).toBe(0);

      // 100 load/unload cycles of 1 MiB PCM each (= 100 MiB cumulative > 16 MiB slab!)
      const oneMibF32 = new Float32Array(256 * 1024);
      oneMibF32.fill(0.1);
      for (let cycle = 0; cycle < 100; cycle++) {
        const h = await uploader.uploadPcmAsset({
          assetId: 10 + (cycle % 400),
          pcmData: oneMibF32,
          channels: 1,
          sampleRateHz: 48_000,
        });
        expect(uploader.getSlabStats().usedBytes).toBe(1024 * 1024);
        uploader.freeSlab(h.slabByteOffset, h.byteLength);
        const s = uploader.getSlabStats();
        expect(s.usedBytes).toBe(0);
        expect(s.freeBlockCount).toBe(1);
        expect(s.fragmentationRatio).toBe(0);
      }

      // Best-fit split + adjacent coalescing test (A | B | C -> free A, free C, free B -> 1 contiguous block)
      const hA = await uploader.uploadPcmAsset({
        assetId: 20,
        pcmData: new Float32Array(1024), // 4096 B
        channels: 1,
      });
      const hB = await uploader.uploadPcmAsset({
        assetId: 21,
        pcmData: new Float32Array(2048), // 8192 B
        channels: 1,
      });
      const hC = await uploader.uploadPcmAsset({
        assetId: 22,
        pcmData: new Float32Array(1024), // 4096 B
        channels: 1,
      });
      uploader.freeSlab(hA.slabByteOffset, hA.byteLength);
      expect(uploader.getSlabStats().freeBlockCount).toBe(2);

      // Best-fit picks exact 4096 B hole left by hA rather than splitting the 16 MiB tail!
      const hReuseA = await uploader.uploadPcmAsset({
        assetId: 23,
        pcmData: new Float32Array(1024),
        channels: 1,
      });
      expect(hReuseA.slabByteOffset).toBe(hA.slabByteOffset);
      expect(uploader.getSlabStats().freeBlockCount).toBe(1);

      // Free in order A -> C -> B to test mergeLeft, mergeRight, and mergeLeft+Right
      uploader.freeSlab(hReuseA.slabByteOffset, hReuseA.byteLength);
      uploader.freeSlab(hC.slabByteOffset, hC.byteLength);
      expect(uploader.getSlabStats().freeBlockCount).toBe(2); // [A] + [C..end]
      uploader.freeSlab(hB.slabByteOffset, hB.byteLength);
      expect(uploader.getSlabStats().freeBlockCount).toBe(1); // Coalesced all!
      expect(uploader.getSlabStats().usedBytes).toBe(0);

      // Fragmentation & descriptive RangeError on true exhaustion
      const big4M = new Float32Array(1024 * 1024); // 4 MiB
      const keep1 = await uploader.uploadPcmAsset({ assetId: 30, pcmData: big4M, channels: 1 });
      const hole1 = await uploader.uploadPcmAsset({ assetId: 31, pcmData: big4M, channels: 1 });
      const keep2 = await uploader.uploadPcmAsset({ assetId: 32, pcmData: big4M, channels: 1 });
      const hole2 = await uploader.uploadPcmAsset({ assetId: 33, pcmData: big4M, channels: 1 });
      uploader.freeSlab(hole1.slabByteOffset, hole1.byteLength);
      uploader.freeSlab(hole2.slabByteOffset, hole2.byteLength);
      const fragStats = uploader.getSlabStats();
      expect(fragStats.freeBytes).toBe(8 * 1024 * 1024);
      expect(fragStats.largestFreeBlockBytes).toBe(4 * 1024 * 1024);
      expect(fragStats.fragmentationRatio).toBeCloseTo(0.5, 4);

      // Requesting 5 MiB (even though 8 MiB total is free across 2x 4 MiB holes) throws descriptive RangeError!
      await expect(
        uploader.uploadPcmAsset({
          assetId: 34,
          pcmData: new Float32Array(1280 * 1024), // 5 MiB
          channels: 1,
        }),
      ).rejects.toThrow(/fragmentation=50\.0%/);

      expect(() => uploader.allocatePingPongPair(3 * 1024 * 1024)).toThrow(
        /largestFreeBlock=4194304 B/,
      );

      // Double-free rejected cleanly
      expect(() => uploader.freeSlab(hole1.slabByteOffset, hole1.byteLength)).toThrow(RangeError);
      uploader.freeSlab(keep1.slabByteOffset, keep1.byteLength);
      uploader.freeSlab(keep2.slabByteOffset, keep2.byteLength);
      expect(uploader.getSlabStats().usedBytes).toBe(0);
      expect(uploader.getSlabStats().freeBlockCount).toBe(1);
    } finally {
      uploader.dispose();
      assetCh.port1.close();
      assetCh.port2.close();
    }
  });

  it('drains full 32-entry voice-ended ring via readVoiceEndedRange in both Mode A SAB and Mode B Transferable Pool', async () => {
    const enc = new AudioPacketScratchEncoder();
    const outL = new Float32Array(128);
    const outR = new Float32Array(128);

    // Upload a tiny 64-frame asset in both Mode A and Mode B
    const setupKernel = async (sab: SharedArrayBuffer | null, port?: TransferableMessagePortLike) => {
      const k = new EngineAudioWorkletKernel();
      const exp = k.initFromModule(dspModule, 48_000, sab);
      if (port) k.attachControlPort(port);
      const assetCh = new MessageChannel();
      k.attachAssetPort(assetCh.port2 as unknown as TransferableMessagePortLike);
      const up = new PcmBankUploader(
        assetCh.port1 as unknown as TransferableMessagePortLike,
        exp.dsp_user_slab_offset(),
        exp.dsp_slab_capacity_bytes(),
      );
      await up.uploadPcmAsset({
        assetId: 50,
        pcmData: new Float32Array(64).fill(0.25),
        channels: 1,
      });
      up.dispose();
      assetCh.port1.close();
      assetCh.port2.close();
      return k;
    };

    // --- Mode A: 64-voice simultaneous stop burst (two 32-voice waves, 0 missed IDs!) ---
    const sab = new SabSpscAudioTransport();
    const kA = await setupKernel(sab.sharedRingBuffer);
    let lastSeqA = 0;
    const seenA: number[] = [];

    for (let wave = 0; wave < 2; wave++) {
      for (let i = 0; i < 32; i++) {
        sab.enqueuePacketWords(
          enc.encodePlayVoice({
            voiceId: wave * 32 + i + 1,
            assetId: 50,
            busId: AudioBusId.Combat,
            priorityTier: 3,
            looping: false,
            spatial3d: false,
            fadeSamples: 16,
          }),
        );
      }
      sab.flush(wave + 1);
      kA.processQuantum(outL, outR);
      const range = sab.readVoiceEndedRange(lastSeqA);
      lastSeqA = range.seq;
      for (let i = 0; i < range.ids.length; i++) {
        seenA.push(range.ids[i]!);
      }
    }
    expect(seenA.length).toBe(64);
    expect(new Set(seenA).size).toBe(64);

    // --- Mode B: 32-voice simultaneous stop burst + 40-voice ring wrap ---
    const chB = new MessageChannel();
    const pool = new TransferablePoolAudioTransport(
      chB.port1 as unknown as TransferableMessagePortLike,
      undefined,
      1,
    );
    const kB = await setupKernel(null, chB.port2 as unknown as TransferableMessagePortLike);
    try {
      for (let i = 0; i < 32; i++) {
        pool.enqueuePacketWords(
          enc.encodePlayVoice({
            voiceId: 200 + i,
            assetId: 50,
            busId: AudioBusId.Combat,
            priorityTier: 3,
            looping: false,
            spatial3d: false,
            fadeSamples: 16,
          }),
        );
      }
      pool.flush(1);
      await flushMicrotasks(6);
      kB.processQuantum(outL, outR);
      // Trigger heartbeat probe to pull back Mode B telemetry + 32-entry ring
      pool.flush(2);
      await flushMicrotasks(6);

      const rangeB = pool.readVoiceEndedRange(0);
      expect(rangeB.seq).toBe(32);
      expect(rangeB.ids.length).toBe(32);
      expect(Array.from(rangeB.ids).sort((a, b) => a - b)).toEqual(
        Array.from({ length: 32 }, (_, i) => 200 + i),
      );
    } finally {
      pool.dispose();
      kB.handleControlMessage({ type: 'SHUTDOWN' });
      chB.port1.close();
      chB.port2.close();
    }
  });

  it('lazily loads PcmBankUploader only when needed, deduplicates concurrent loads, and honors preloadUploader: true + ./uploader & ./gate subpaths', async () => {
    const g = globalThis as Record<string, unknown>;
    const origCtx = g.AudioContext;
    const origNode = g.AudioWorkletNode;
    const origCrossOrigin = g.crossOriginIsolated;

    const liteWasmPath = resolve(import.meta.dirname, '../dist/gerry_audio_dsp.lite.wasm');
    const liteBytes = new Uint8Array(readFileSync(liteWasmPath));

    const makeMockEnv = () => {
      const kernel = new EngineAudioWorkletKernel();
      const ctx = {
        state: 'running' as AudioContextState,
        sampleRate: 48_000,
        destination: { label: 'mock-dest' } as unknown as AudioNode,
        audioWorklet: { addModule: vi.fn(async () => {}) },
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        close: vi.fn(async () => {}),
        resume: vi.fn(async () => {}),
        suspend: vi.fn(async () => {}),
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

      return { ctx, kernel, MockWorkletNode };
    };

    Object.defineProperty(g, 'crossOriginIsolated', {
      value: false,
      configurable: true,
      writable: true,
    });
    g.AudioContext = function () {
      throw new Error('unexpected AudioContext construction');
    };

    try {
      // 1. Default lazy create(): hasUploader === false, pre-reservations migrate on ensureUploader()
      const envLazy = makeMockEnv();
      g.AudioWorkletNode = envLazy.MockWorkletNode;
      const lazyHost = await AudioEngineHost.create({
        context: envLazy.ctx,
        profile: 'lite',
        wasmUrlOrSource: liteBytes,
      });

      expect(lazyHost.hasUploader).toBe(false);
      expect(lazyHost.uploader.getSlabStats().usedBytes).toBe(0);
      const [pingOff, pongOff] = lazyHost.uploader.allocatePingPongPair(1024);
      expect(lazyHost.hasUploader).toBe(false);
      expect(lazyHost.uploader.getSlabStats().usedBytes).toBe(2048);

      const loadA = lazyHost.ensureUploader();
      const loadB = lazyHost.getUploader();
      expect(loadA).toBe(loadB);
      const concreteUploader = await loadA;
      expect(lazyHost.hasUploader).toBe(true);
      expect(lazyHost.getUploader()).toBe(concreteUploader);
      expect(concreteUploader.getSlabStats().usedBytes).toBe(2048);

      concreteUploader.freeSlab(pingOff, 1024);
      concreteUploader.freeSlab(pongOff, 1024);
      expect(concreteUploader.getSlabStats().usedBytes).toBe(0);

      const uploaded = await lazyHost.uploader.uploadPcmAsset({
        assetId: 55,
        pcmData: new Float32Array(128).fill(0.1),
        channels: 1,
        sampleRateHz: 48_000,
      });
      expect(uploaded.assetId).toBe(55);
      await lazyHost.close();
      envLazy.kernel.handleControlMessage({ type: 'SHUTDOWN' });

      // 2. Closing a lazy host without ever loading uploader never instantiates it
      const envNever = makeMockEnv();
      g.AudioWorkletNode = envNever.MockWorkletNode;
      const unusedHost = await AudioEngineHost.create({
        context: envNever.ctx,
        profile: 'lite',
        wasmUrlOrSource: liteBytes,
      });
      expect(unusedHost.hasUploader).toBe(false);
      await unusedHost.close();
      expect(unusedHost.hasUploader).toBe(false);
      await expect(unusedHost.ensureUploader()).rejects.toThrow(/disposed/i);
      envNever.kernel.handleControlMessage({ type: 'SHUTDOWN' });

      // 3. Verify ./uploader, ./gate, and async runBrowserAudioWorkletGate04 subpath modules
      const [indexMod, uploaderMod, gateMod] = await Promise.all([
        import('../src/index'),
        import('../src/pcm-uploader'),
        import('../src/gate-0-4-browser'),
      ]);
      expect(uploaderMod.PcmBankUploader).toBe(indexMod.PcmBankUploader);
      expect(typeof indexMod.runBrowserAudioWorkletGate04).toBe('function');
      expect(typeof gateMod.runBrowserAudioWorkletGate04).toBe('function');

      // 4. preloadUploader: true initializes PcmBankUploader synchronously before create() resolves
      const envEager = makeMockEnv();
      g.AudioWorkletNode = envEager.MockWorkletNode;
      const eagerHost = await AudioEngineHost.create({
        context: envEager.ctx,
        profile: 'lite',
        wasmUrlOrSource: liteBytes,
        preloadUploader: true,
      });
      expect(eagerHost.hasUploader).toBe(true);
      const syncUploader = eagerHost.getUploader();
      expect(syncUploader instanceof uploaderMod.PcmBankUploader).toBe(true);
      expect(syncUploader === eagerHost.uploader).toBe(true);
      await eagerHost.close();
      envEager.kernel.handleControlMessage({ type: 'SHUTDOWN' });
    } finally {
      Object.defineProperty(g, 'crossOriginIsolated', {
        value: origCrossOrigin,
        configurable: true,
        writable: true,
      });
      g.AudioContext = origCtx;
      g.AudioWorkletNode = origNode;
    }
  });

  it('enforces v4 GE_ABI_MISMATCH on SPSC/Mode-B headers, supports Q2.14/Q4.12/SetVoiceExt, and exports slim ./host subpath', async () => {
    expect(packAudioGainQ2_14(1.0)).toBe(16_384);
    expect(unpackAudioGainQ2_14(packAudioGainQ2_14(3.98))).toBeCloseTo(3.98, 3);
    expect(packAudioPitchQ4_12(1.0)).toBe(AUDIO_PITCH_Q4_12_ONE);
    expect(unpackAudioPitchQ4_12(AUDIO_PITCH_Q4_12_ONE)).toBe(1.0);

    // 1. SPSC v4 header checks + GE_ABI_MISMATCH rejection on version or layout hash drift
    const sabTransport = new SabSpscAudioTransport(undefined, 96_000);
    const sabU32 = new Uint32Array(sabTransport.sharedRingBuffer);
    expect(Atomics.load(sabU32, AUDIO_SPSC_U32_INDEX.sampleRateHz)).toBe(96_000);
    expect(Atomics.load(sabU32, AUDIO_SPSC_U32_INDEX.dspAbiVersion)).toBe(DSP_ABI_VERSION);
    expect(Atomics.load(sabU32, AUDIO_SPSC_U32_INDEX.layoutHashLo) >>> 0).toBe(
      DSP_ABI_LAYOUT_HASH_LO >>> 0,
    );
    expect(() => validateAudioSpscRingSab(sabTransport.sharedRingBuffer)).not.toThrow();

    Atomics.store(sabU32, AUDIO_SPSC_U32_INDEX.dspAbiVersion, 0x0003_0000);
    expect(() => validateAudioSpscRingSab(sabTransport.sharedRingBuffer)).toThrow(/GE_ABI_MISMATCH/);
    Atomics.store(sabU32, AUDIO_SPSC_U32_INDEX.dspAbiVersion, DSP_ABI_VERSION);
    Atomics.store(sabU32, AUDIO_SPSC_U32_INDEX.layoutHashHi, (DSP_ABI_LAYOUT_HASH_HI ^ 0x55) >>> 0);
    expect(() => validateAudioSpscRingSab(sabTransport.sharedRingBuffer)).toThrow(/GE_ABI_MISMATCH/);
    Atomics.store(sabU32, AUDIO_SPSC_U32_INDEX.layoutHashHi, DSP_ABI_LAYOUT_HASH_HI >>> 0);

    // 2. Mode B Transferable header rejects mismatched ABI major cleanly
    const modeBKernel = new EngineAudioWorkletKernel();
    const dspModule = await WebAssembly.compile(new Uint8Array(readFileSync(WASM_PATH)));
    const exp = modeBKernel.initFromModule(dspModule, 48_000, null, 'full');
    expect(exp.dsp_query_caps?.()).toBeGreaterThan(0);
    const ch = new MessageChannel();
    modeBKernel.attachControlPort(ch.port2 as unknown as TransferableMessagePortLike);
    const errors: string[] = [];
    ch.port1.onmessage = (ev: { data: unknown }) => {
      const msg = ev.data as { type?: string; message?: string };
      if (msg?.type === 'DSP_ERROR' && typeof msg.message === 'string') {
        errors.push(msg.message);
      }
    };
    const staleBatch = new ArrayBuffer(AUDIO_TRANSFER_BATCH_TOTAL_BYTES);
    const staleU32 = new Uint32Array(staleBatch);
    staleU32[AUDIO_TRANSFER_BATCH_BYTE_OFFSETS.magic >>> 2] = AUDIO_SPSC_MAGIC;
    staleU32[AUDIO_TRANSFER_BATCH_BYTE_OFFSETS.flags >>> 2] =
      (3 << AUDIO_TRANSFER_ABI_MAJOR_SHIFT) >>> 0;
    ch.port1.postMessage(staleBatch, [staleBatch]);
    await flushMicrotasks();
    expect(errors.some((e) => e.includes('GE_ABI_MISMATCH'))).toBe(true);
    modeBKernel.handleControlMessage({ type: 'SHUTDOWN' });
    ch.port1.close();

    // 3. encodeSetVoiceExt + extended telemetry over real Wasm DSP
    const enc = new AudioPacketScratchEncoder();
    const dv = new DataView(enc.buffer);
    enc.encodePlayVoice({
      voiceId: 9,
      assetId: BuiltinProceduralAssetId.RifleShot,
      busId: AudioBusId.Combat,
      priorityTier: 3,
      gain: 2.5,
      pitchRatio: 1.00024,
      reverbSend: 0.4,
    });
    expect(dv.getUint16(AUDIO_PACKET_BYTE_OFFSETS.voiceGainQ2_14, true)).toBe(packAudioGainQ2_14(2.5));
    expect(dv.getUint16(AUDIO_PACKET_BYTE_OFFSETS.voicePitchQ4_12, true)).toBe(
      packAudioPitchQ4_12(1.00024),
    );

    const sab2 = new SabSpscAudioTransport();
    sab2.enqueuePacketWords(enc.u32, 0);
    sab2.enqueuePacketWords(
      enc.encodeSetVoiceExt({
        voiceId: 9,
        startOffsetFrames: 64,
        reverbPreset: AudioReverbPreset.LargeCathedral,
        enableDoppler: true,
        velZ: 12.5,
        coneDirZ: 1.0,
        coneInnerCos: 0.9,
        coneOuterCos: 0.5,
        coneOuterGain: 0.2,
      }),
      0,
    );
    sab2.flush(1);
    const sabKernel = new EngineAudioWorkletKernel();
    sabKernel.initFromModule(dspModule, 48_000, sab2.sharedRingBuffer);
    const outL = new Float32Array(128);
    const outR = new Float32Array(128);
    sabKernel.processQuantum(outL, outR);
    sabKernel.processQuantum(outL, outR);
    const telem = sab2.readTelemetry();
    expect(telem.reverbActiveFlag).toBe(1);
    expect(telem.dspDroppedPackets).toBe(0);
    sabKernel.handleControlMessage({ type: 'SHUTDOWN' });

    // 4. Verify slim ./host subpath excludes EngineAudioWorkletKernel and PcmBankUploader runtime exports
    const [indexMod, hostMod] = await Promise.all([
      import('../src/index'),
      import('../src/host'),
    ]);
    expect(hostMod.AudioEngineHost).toBe(indexMod.AudioEngineHost);
    expect('EngineAudioWorkletKernel' in hostMod).toBe(false);
    expect('runBrowserAudioWorkletGate04' in hostMod).toBe(false);
  });
});
