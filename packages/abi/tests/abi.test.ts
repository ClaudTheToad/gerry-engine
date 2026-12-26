import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  AUDIO_BUS_COUNT,
  AUDIO_BUS_MASTER,
  AUDIO_COMMAND_PACKET_BYTES,
  AUDIO_FMT_IMA_ADPCM,
  AUDIO_FMT_PCM_F32,
  AUDIO_FMT_PCM_I16,
  AUDIO_HOST_FLAG_SUSPENDED,
  AUDIO_PACKET_BYTE_OFFSETS,
  AUDIO_SPSC_ALIGN,
  AUDIO_SPSC_BYTE_OFFSETS,
  AUDIO_SPSC_CAPACITY,
  AUDIO_SPSC_HEADER_BYTES,
  AUDIO_SPSC_HOST_FLAGS_OFFSET,
  AUDIO_SPSC_HOST_FLAGS_U32_INDEX,
  AUDIO_SPSC_MAGIC,
  AUDIO_SPSC_MASK,
  AUDIO_SPSC_TOTAL_BYTES,
  AUDIO_SPSC_U32_INDEX,
  AUDIO_TRANSFER_BATCH_BYTE_OFFSETS,
  AUDIO_TRANSFER_BATCH_CAPACITY,
  AUDIO_TRANSFER_BATCH_HEADER_BYTES,
  AUDIO_TRANSFER_BATCH_TOTAL_BYTES,
  AUDIO_TRANSFER_POOL_BUFFERS,
  AUDIO_WASM_MEMORY_BYTES,
  AUDIO_WASM_MEMORY_PAGES,
  AudioBusId,
  AudioOpcode,
  AudioSampleFormat,
  INPUT_BYTE_OFFSETS,
  INPUT_FRAME_STATE_ALIGN,
  INPUT_FRAME_STATE_BYTES,
  INPUT_I32_INDEX,
  INPUT_U64_INDEX,
  RENDER_BUCKET_BYTE_OFFSETS,
  RENDER_BUCKET_DESCRIPTOR_BYTES,
  RENDER_FRAME_HEADER_BYTES,
  RENDER_FRAME_MAGIC,
  RENDER_HEADER_BYTE_OFFSETS,
  RENDER_INSTANCE_BYTE_OFFSETS,
  RENDER_INSTANCE_RECORD_BYTES,
  RENDER_MAX_INSTANCES,
  RENDER_WEBGL2_TEX_HEIGHT,
  RENDER_WEBGL2_TEX_WIDTH,
  SIM_WASM_MEMORY_BYTES,
  SIM_WASM_MEMORY_PAGES,
  STATIC_BOX_COLLIDER_BYTE_OFFSETS,
  STATIC_BOX_COLLIDER_DESC_ALIGN,
  STATIC_BOX_COLLIDER_DESC_FLOATS,
  STATIC_BOX_COLLIDER_DESC_SIZE,
  STATIC_MAT_FLOOR,
  STATIC_MAT_OCCLUSION_WALL,
  STATIC_MAT_PILLAR,
  STATIC_SCENE_BOX_COUNT,
  WASM_SIMD128_PROBE_BYTES,
  createInputBufferViews,
  decodeQ24_8,
  decodeSnorm16,
  encodeQ24_8,
  encodeSnorm16,
  isAudioFlagLooping,
  isAudioFlagSpatial3d,
  packAudioBusAndFlags,
  packI16PairLE,
  supportsWasmRelaxedSimd,
  supportsWasmSimd128,
  unpackAudioBusId,
  unpackAudioPriorityTier,
} from '../src/index';

describe('Gate 0.1 — Cross-Layer Rust <-> TypeScript ABI Byte-Exact Parity', () => {
  it('matches InputFrameState 64-byte layout byte-for-byte', () => {
    expect(INPUT_FRAME_STATE_BYTES).toBe(64);
    expect(INPUT_FRAME_STATE_ALIGN).toBe(64);
    expect(INPUT_BYTE_OFFSETS).toEqual({
      buttonsHeld: 0,
      buttonsPressedLatch: 8,
      buttonsReleasedLatch: 16,
      timestampUs: 24,
      mouseDxAccum: 32,
      mouseDyAccum: 36,
      wheelAccum: 40,
      statusFlags: 44,
      gamepadAxesSnorm16: 48,
      frameEpoch: 60,
    });
    expect(INPUT_U64_INDEX).toEqual({
      buttonsHeld: 0,
      buttonsPressedLatch: 1,
      buttonsReleasedLatch: 2,
      timestampUs: 3,
    });
    expect(INPUT_I32_INDEX).toEqual({
      mouseDxAccum: 8,
      mouseDyAccum: 9,
      wheelAccum: 10,
      statusFlags: 11,
      gamepadAxesWord0: 12,
      gamepadAxesWord1: 13,
      gamepadAxesWord2: 14,
      frameEpoch: 15,
    });
  });

  it('matches RenderFrameHeader (64B), RenderBucketDescriptor (16B), and RenderInstanceRecord (32B)', () => {
    expect(RENDER_FRAME_MAGIC).toBe(0x33454e47);
    expect(RENDER_MAX_INSTANCES).toBe(65_536);
    expect(RENDER_WEBGL2_TEX_WIDTH).toBe(2048);
    expect(RENDER_WEBGL2_TEX_HEIGHT).toBe(64);
    expect(SIM_WASM_MEMORY_PAGES).toBe(512);
    expect(SIM_WASM_MEMORY_BYTES).toBe(33_554_432);

    expect(RENDER_FRAME_HEADER_BYTES).toBe(64);
    expect(RENDER_HEADER_BYTE_OFFSETS).toEqual({
      magicVersion: 0,
      wasmMemoryPages: 4,
      frameIndex: 8,
      interpAlpha: 12,
      instanceBufByteOffset: 16,
      visibleInstanceCount: 20,
      bucketBufByteOffset: 24,
      activeBucketCount: 28,
      cameraOriginAndFar: 32,
      cameraRotQuat: 48,
    });

    expect(RENDER_BUCKET_DESCRIPTOR_BYTES).toBe(16);
    expect(RENDER_BUCKET_BYTE_OFFSETS).toEqual({
      meshId: 0,
      materialId: 4,
      firstInstance: 8,
      instanceCount: 12,
    });

    expect(RENDER_INSTANCE_RECORD_BYTES).toBe(32);
    expect(RENDER_INSTANCE_BYTE_OFFSETS).toEqual({
      posScale: 0,
      rotQuat: 16,
    });

    expect(STATIC_SCENE_BOX_COUNT).toBe(24);
    expect(STATIC_BOX_COLLIDER_DESC_SIZE).toBe(32);
    expect(STATIC_BOX_COLLIDER_DESC_ALIGN).toBe(16);
    expect(STATIC_BOX_COLLIDER_DESC_FLOATS).toBe(8);
    expect(STATIC_MAT_FLOOR).toBe(0);
    expect(STATIC_MAT_PILLAR).toBe(1);
    expect(STATIC_MAT_OCCLUSION_WALL).toBe(2);
    expect(STATIC_BOX_COLLIDER_BYTE_OFFSETS).toEqual({
      center: 0,
      halfExtents: 12,
      meta: 24,
    });
  });

  it('matches AudioSpscRingBuffer (65,920B), Mode B Transferable Pool (4 x 4,160B), and AudioCommandPacket (32B)', () => {
    expect(AUDIO_SPSC_MAGIC).toBe(0x41554431);
    expect(AUDIO_SPSC_CAPACITY).toBe(2048);
    expect(AUDIO_SPSC_MASK).toBe(2047);
    expect(AUDIO_SPSC_HEADER_BYTES).toBe(384);
    expect(AUDIO_SPSC_TOTAL_BYTES).toBe(65_920);
    expect(AUDIO_SPSC_ALIGN).toBe(128);
    expect(AUDIO_HOST_FLAG_SUSPENDED).toBe(1);
    expect(AUDIO_SPSC_HOST_FLAGS_OFFSET).toBe(256);
    expect(AUDIO_SPSC_HOST_FLAGS_U32_INDEX).toBe(64);
    expect(AUDIO_WASM_MEMORY_PAGES).toBe(1024);
    expect(AUDIO_WASM_MEMORY_BYTES).toBe(67_108_864);

    expect(AUDIO_BUS_COUNT).toBe(5);
    expect(AUDIO_BUS_MASTER).toBe(5);
    expect(AudioBusId.Master).toBe(5);

    expect(AUDIO_SPSC_BYTE_OFFSETS).toEqual({
      producerLine: 0,
      head: 0,
      capacityMask: 4,
      magic: 8,
      droppedPackets: 12,
      appleL2Guard: 64,
      consumerLine: 128,
      tail: 128,
      telemetryLine: 192,
      activeVoices: 192,
      quantumUsQ8: 196,
      peakLBits: 200,
      peakRBits: 204,
      underrunCount: 208,
      streamRefillMask: 212,
      hostControlLine: 256,
      hostFlags: 256,
      slots: 384,
    });
    expect(AUDIO_SPSC_U32_INDEX).toEqual({
      head: 0,
      capacityMask: 1,
      magic: 2,
      droppedPackets: 3,
      tail: 32,
      activeVoices: 48,
      quantumUsQ8: 49,
      peakLBits: 50,
      peakRBits: 51,
      underrunCount: 52,
      streamRefillMask: 53,
      hostFlags: 64,
      slotsBase: 96,
    });

    expect(AUDIO_TRANSFER_POOL_BUFFERS).toBe(4);
    expect(AUDIO_TRANSFER_BATCH_CAPACITY).toBe(128);
    expect(AUDIO_TRANSFER_BATCH_HEADER_BYTES).toBe(64);
    expect(AUDIO_TRANSFER_BATCH_TOTAL_BYTES).toBe(4_160);
    expect(AUDIO_TRANSFER_BATCH_BYTE_OFFSETS.packets).toBe(64);

    expect(AUDIO_COMMAND_PACKET_BYTES).toBe(32);
    expect(AudioOpcode.CommitAsset).toBe(7);
    expect(AUDIO_FMT_PCM_F32).toBe(0);
    expect(AUDIO_FMT_PCM_I16).toBe(1);
    expect(AUDIO_FMT_IMA_ADPCM).toBe(2);
    expect(AudioSampleFormat).toEqual({ PcmF32: 0, PcmI16: 1, ImaAdpcm: 2 });
    expect(AUDIO_PACKET_BYTE_OFFSETS.opcode).toBe(0);
    expect(AUDIO_PACKET_BYTE_OFFSETS.payload).toBe(8);
    expect(AUDIO_PACKET_BYTE_OFFSETS.voiceFadeSamplesU16).toBe(30);
    expect(AUDIO_PACKET_BYTE_OFFSETS.commitEncodingAndChannels).toBe(28);
    const packed = packAudioBusAndFlags(2, 3, true, true);
    expect(packed).toBe(0xda);
    expect(unpackAudioBusId(packed)).toBe(2);
    expect(unpackAudioPriorityTier(packed)).toBe(3);
    expect(isAudioFlagLooping(packed)).toBe(true);
    expect(isAudioFlagSpatial3d(packed)).toBe(true);
    const packedOneShotNonSpatial = packAudioBusAndFlags(AudioBusId.Master, 5, false, false);
    expect(unpackAudioBusId(packedOneShotNonSpatial)).toBe(AudioBusId.Master);
    expect(unpackAudioPriorityTier(packedOneShotNonSpatial)).toBe(5);
    expect(isAudioFlagLooping(packedOneShotNonSpatial)).toBe(false);
    expect(isAudioFlagSpatial3d(packedOneShotNonSpatial)).toBe(false);
  });

  it('encodes Q24.8 fixed-point (saturated), SNORM16 pairs, rejects invalid offsets, and validates Wasm relaxed-simd probe cleanly', () => {
    expect(decodeQ24_8(encodeQ24_8(1.5))).toBe(1.5);
    expect(decodeQ24_8(encodeQ24_8(-12.25))).toBe(-12.25);
    expect(encodeQ24_8(1e12)).toBe(2147483647);
    expect(encodeQ24_8(-1e12)).toBe(-2147483648);
    expect(encodeQ24_8(Number.NaN)).toBe(0);
    expect(decodeSnorm16(Number.NaN)).toBe(0);
    expect(decodeSnorm16(Number.POSITIVE_INFINITY)).toBe(0);
    expect(decodeSnorm16(Number.NEGATIVE_INFINITY)).toBe(0);

    const buf = new ArrayBuffer(128);
    expect(() => createInputBufferViews(buf, -64)).toThrow(RangeError);
    expect(() => createInputBufferViews(buf, 4)).toThrow(RangeError);
    expect(() => createInputBufferViews(buf, 8)).toThrow(RangeError);
    expect(() => createInputBufferViews(buf, Number.NaN)).toThrow(RangeError);
    const aligned64 = createInputBufferViews(buf, 64);
    expect(aligned64.byteOffset).toBe(64);
    const views = createInputBufferViews(buf);
    views.i32[INPUT_I32_INDEX.gamepadAxesWord0] = packI16PairLE(
      encodeSnorm16(-1.0),
      encodeSnorm16(0.5),
    );
    expect(views.i16[24]).toBe(-32767);
    expect(decodeSnorm16(views.i16[25]!)).toBeCloseTo(0.5, 4);

    expect(WASM_SIMD128_PROBE_BYTES.byteLength).toBe(43);
    expect(supportsWasmSimd128()).toBe(true);
    expect(supportsWasmRelaxedSimd()).toBe(true);
  });

  it('instantiates zero-glue engine_sim_simd128.wasm (32 MiB) & engine_audio_dsp.wasm (64 MiB) with {} imports', async () => {
    const wasmDir = resolve(import.meta.dirname, '../wasm');
    const simPath = resolve(wasmDir, 'engine_sim_simd128.wasm');
    const dspPath = resolve(wasmDir, 'engine_audio_dsp.wasm');
    if (!existsSync(simPath) || !existsSync(dspPath)) {
      throw new Error(
        `Missing Wasm binaries in ${wasmDir}. Run 'pnpm build:wasm' first.`,
      );
    }
    const simBytes = readFileSync(simPath);
    const dspBytes = readFileSync(dspPath);

    const simInst = (await WebAssembly.instantiate(simBytes, {})).instance;
    const dspInst = (await WebAssembly.instantiate(dspBytes, {})).instance;

    const simExports = simInst.exports as {
      memory: WebAssembly.Memory;
      sim_init: () => void;
      sim_input_state_ptr: () => number;
      sim_render_header_ptr: () => number;
      sim_step: (dt: number) => number;
    };
    const dspExports = dspInst.exports as {
      memory: WebAssembly.Memory;
      dsp_init: (sr: number) => void;
      dsp_inbox_ptr: () => number;
      dsp_telemetry_ptr: () => number;
      dsp_process_quantum: (count: number) => void;
    };

    expect(simExports.memory.buffer.byteLength).toBe(SIM_WASM_MEMORY_BYTES);
    expect(dspExports.memory.buffer.byteLength).toBe(AUDIO_WASM_MEMORY_BYTES);

    simExports.sim_init();
    const hdrOffset = simExports.sim_render_header_ptr();
    const hdrU32 = new Uint32Array(simExports.memory.buffer, hdrOffset, 16);
    expect(hdrU32[0]).toBe(RENDER_FRAME_MAGIC);
    expect(hdrU32[1]).toBe(SIM_WASM_MEMORY_PAGES);

    const inputOffset = simExports.sim_input_state_ptr();
    expect(inputOffset % 64).toBe(0);

    dspExports.dsp_init(48_000);
    expect(dspExports.dsp_inbox_ptr() % 32).toBe(0);
    expect(dspExports.dsp_telemetry_ptr() % 64).toBe(0);
    dspExports.dsp_process_quantum(0);
  });
});
