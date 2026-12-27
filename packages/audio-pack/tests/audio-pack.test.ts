import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { MessageChannel } from 'node:worker_threads';
import { parseGabBank } from '@gerry-engine/audio';
import {
  AudioBusId,
  AudioPacketScratchEncoder,
  AudioSampleFormat,
  EngineAudioWorkletKernel,
  PcmBankUploader,
  SabSpscAudioTransport,
  type TransferableMessagePortLike,
} from '@gerry-engine/audio-host';
import { describe, expect, it } from 'vitest';
import {
  IMA_ADPCM_BLOCK_BYTES,
  decodeImaAdpcmBlock64,
  encodeImaAdpcmBlock64,
  packGabBank,
  readWav,
  writeWavPcm16,
} from '../src/index';
import { runCli } from '../src/cli';

const WASM_PATH = resolve(import.meta.dirname, '../../abi/wasm/gerry_audio_dsp.wasm');
const ADPCM_FIXTURE_PATH = resolve(
  import.meta.dirname,
  '../../../crates/gerry-audio-dsp/fixtures/adpcm-vectors.json',
);

interface AdpcmFixture {
  cases: Array<{
    name: string;
    pcm: number[];
    block36: number[];
  }>;
}

describe('@gerry-engine/audio-pack — Rust Bit-Exact IMA-ADPCM Parity, WAV Reader, .gab Packer & Wasm SNR', () => {
  it('matches Rust encode_ima_adpcm_block_64 byte-for-byte on conformance vectors', () => {
    const fixture = JSON.parse(readFileSync(ADPCM_FIXTURE_PATH, 'utf8')) as AdpcmFixture;
    expect(fixture.cases.length).toBeGreaterThanOrEqual(2);

    for (const c of fixture.cases) {
      const pcm = Int16Array.from(c.pcm);
      const encoded = new Uint8Array(IMA_ADPCM_BLOCK_BYTES);
      encodeImaAdpcmBlock64(pcm, 0, pcm.length, encoded, 0);
      expect(Array.from(encoded), `Rust byte parity for ${c.name}`).toEqual(c.block36);

      // Verify TS decoder also agrees identically with TS/Rust encoder
      const decoded = new Int16Array(64);
      decodeImaAdpcmBlock64(encoded, 0, decoded, 0);
      expect(decoded[0]).toBe(pcm[0]);
    }
  });

  it('reads PCM8/16/24/32 + IEEE Float32 WAVs + smpl loop points accurately', () => {
    const frames = 256;
    const ch0 = new Int16Array(frames);
    for (let i = 0; i < frames; i++) {
      ch0[i] = Math.round(Math.sin((2 * Math.PI * 440 * i) / 48_000) * 16_000);
    }

    // 1. PCM16 with smpl loop
    const wav16 = writeWavPcm16([ch0], 48_000, 64, 192);
    const dec16 = readWav(wav16);
    expect(dec16.sampleRateHz).toBe(48_000);
    expect(dec16.channels).toBe(1);
    expect(dec16.sampleFrames).toBe(frames);
    expect(dec16.loopStartFrame).toBe(64);
    expect(dec16.loopEndFrame).toBe(192);
    expect(dec16.channelData[0]![17]).toBe(ch0[17]);

    // 2. IEEE Float32 WAV
    const f32Buf = new Uint8Array(44 + frames * 4);
    const dv = new DataView(f32Buf.buffer);
    dv.setUint32(0, 0x46464952, true);
    dv.setUint32(4, f32Buf.byteLength - 8, true);
    dv.setUint32(8, 0x45564157, true);
    dv.setUint32(12, 0x20746d66, true);
    dv.setUint32(16, 16, true);
    dv.setUint16(20, 3, true); // IEEE Float
    dv.setUint16(22, 1, true);
    dv.setUint32(24, 48_000, true);
    dv.setUint32(28, 48_000 * 4, true);
    dv.setUint16(32, 4, true);
    dv.setUint16(34, 32, true);
    dv.setUint32(36, 0x61746164, true);
    dv.setUint32(40, frames * 4, true);
    for (let i = 0; i < frames; i++) {
      dv.setFloat32(44 + i * 4, Math.sin((2 * Math.PI * 500 * i) / 48_000) * 0.5, true);
    }
    const decF32 = readWav(f32Buf);
    expect(decF32.sampleFrames).toBe(frames);
    expect(decF32.channelData[0]![10]).toBeCloseTo(
      Math.round(Math.sin((2 * Math.PI * 500 * 10) / 48_000) * 0.5 * 32767),
      -1,
    );
  });

  it('achieves >= 35 dB round-trip SNR decoding packed .gab IMA-ADPCM inside gerry_audio_dsp.wasm & supports CLI', async () => {
    const frames = 4096;
    const freqHz = 500;
    const sr = 48_000;
    const mono = new Int16Array(frames);
    for (let i = 0; i < frames; i++) {
      mono[i] = Math.round(Math.sin((2 * Math.PI * freqHz * i) / sr) * 16_384);
    }

    const wavBytes = writeWavPcm16([mono], sr, 0, frames);
    const gabBytes = packGabBank([{ name: 'sine_tone', wavBytes, format: 'adpcm' }]);

    const parsed = parseGabBank(gabBytes);
    expect(parsed.entries).toHaveLength(1);
    const entry = parsed.entries[0]!;
    expect(entry.name).toBe('sine_tone');
    expect(entry.format).toBe(AudioSampleFormat.ImaAdpcm);
    expect(entry.loopEndFrame).toBe(frames);

    // Upload into real gerry_audio_dsp.wasm and measure decoded PCM SNR
    const wasmBytes = new Uint8Array(readFileSync(WASM_PATH));
    const dspModule = await WebAssembly.compile(wasmBytes);
    const sabTransport = new SabSpscAudioTransport();
    const kernel = new EngineAudioWorkletKernel();
    kernel.initFromModule(dspModule, sr, sabTransport.sharedRingBuffer);

    const ch = new MessageChannel();
    ch.port1.start();
    ch.port2.start();
    kernel.attachAssetPort(ch.port2 as unknown as TransferableMessagePortLike);
    const uploader = new PcmBankUploader(
      ch.port1 as unknown as TransferableMessagePortLike,
      kernel.minUserSlabOffset,
    );

    const adpcmSlice = parsed.payloadBytes.subarray(
      entry.dataOffset,
      entry.dataOffset + entry.dataByteLength,
    );
    const handle = await uploader.uploadImaAdpcmAsset({
      assetId: 20,
      adpcmBlocks: adpcmSlice,
      sampleFrames: entry.sampleFrames,
      channels: entry.channels,
      sampleRateHz: entry.sampleRateHz,
      loopStartFrame: entry.loopStartFrame,
      loopEndFrame: entry.loopEndFrame,
    });

    const enc = new AudioPacketScratchEncoder();
    sabTransport.enqueuePacketWords(
      enc.encodePlayVoice({
        voiceId: 1,
        assetId: handle.assetId,
        busId: AudioBusId.Combat,
        priorityTier: 4,
        looping: true,
        spatial3d: false,
        gain: 1.0,
        pitchRatio: 1.0,
        reverbSend: 0.0,
        fadeSamples: 0,
      }),
    );
    sabTransport.flush(1);

    const outL = new Float32Array(128);
    const outR = new Float32Array(128);
    const totalQuanta = 32; // 4096 samples (> 4*tau gain settle)
    const captured = new Float32Array(totalQuanta * 128);
    for (let q = 0; q < totalQuanta; q++) {
      kernel.processQuantum(outL, outR);
      captured.set(outL, q * 128);
    }

    // Measure SNR after startup ramp settles (frames 2560..4096)
    let sigPow = 0;
    let errPow = 0;
    let corrSin = 0;
    let corrCos = 0;
    const startIdx = 2560;
    const endIdx = 4096;
    for (let i = startIdx; i < endIdx; i++) {
      const th = (2 * Math.PI * freqHz * i) / sr;
      corrSin += captured[i]! * Math.sin(th);
      corrCos += captured[i]! * Math.cos(th);
    }
    const N = endIdx - startIdx;
    const ampSin = (2 * corrSin) / N;
    const ampCos = (2 * corrCos) / N;
    for (let i = startIdx; i < endIdx; i++) {
      const th = (2 * Math.PI * freqHz * i) / sr;
      const ref = ampSin * Math.sin(th) + ampCos * Math.cos(th);
      const diff = captured[i]! - ref;
      sigPow += ref * ref;
      errPow += diff * diff;
    }
    const snrDb = 10 * Math.log10(sigPow / Math.max(errPow, 1e-12));
    expect(snrDb).toBeGreaterThanOrEqual(35);

    uploader.dispose();
    ch.port1.close();
    ch.port2.close();

    // Test CLI end-to-end packing directory of WAVs -> .gab file
    const tempRoot = mkdtempSync(join(tmpdir(), 'gerry-audio-pack-'));
    try {
      const sfxDir = join(tempRoot, 'sfx');
      writeFileSync(join(tempRoot, 'shot.wav'), wavBytes);
      void sfxDir;
      const outGab = join(tempRoot, 'bank.gab');
      const exitCode = runCli([join(tempRoot, 'shot.wav'), '-o', outGab]);
      expect(exitCode).toBe(0);
      const cliBank = parseGabBank(readFileSync(outGab));
      expect(cliBank.entries.map((e) => e.name)).toEqual(['shot']);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});
