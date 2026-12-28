import {
  AUDIO_COMMAND_PACKET_BYTES,
  AUDIO_COMMAND_PACKET_U32_WORDS,
  AUDIO_PACKET_BYTE_OFFSETS,
  AudioBusId,
  AudioOpcode,
  AudioParamId,
  AudioSampleFormat,
  packAudioBusAndFlags,
} from './abi.generated';

export { AudioBusId, AudioParamId, AudioSampleFormat };

export const DEFAULT_USER_SLAB_START_OFFSET = 4_718_592; // 4.5 MiB fallback before DSP_READY (safe up to 192 kHz)
export const DEFAULT_SLAB_CAPACITY_BYTES = 56 * 1024 * 1024; // 56.0 MiB static sample slab
export const DEFAULT_UPLOAD_TIMEOUT_MS = 10_000 as const;
export const MIN_USER_ASSET_ID = 8 as const;
export const MAX_USER_ASSET_ID = 511 as const;
export const MIN_ASSET_SAMPLE_RATE_HZ = 8_000 as const;
export const MAX_ASSET_SAMPLE_RATE_HZ = 192_000 as const;
export const IMA_ADPCM_BLOCK_FRAMES_CONST = 64 as const;
export const IMA_ADPCM_BLOCK_BYTES_CONST = 36 as const;

export const BuiltinProceduralAssetId = {
  RifleShot: 0,
  RicochetImpact: 1,
  FootstepConcrete: 2,
  Explosion: 3,
  CriticalPing: 4,
  SynthDialogue: 5,
  CombatMusicStem: 6,
  DecorrelatedWindAmbience: 7,
} as const;

export interface PlayVoiceParams {
  voiceId: number;
  assetId: number;
  busId: number;
  priorityTier: number;
  looping?: boolean;
  spatial3d?: boolean;
  posX?: number;
  posY?: number;
  posZ?: number;
  gain?: number;
  pitchRatio?: number;
  obstruction?: number;
  occlusion?: number;
  reverbSend?: number;
  fadeSamples?: number;
}

export interface UpdateVoiceSpatialParams {
  voiceId: number;
  simTick?: number;
  posX: number;
  posY: number;
  posZ: number;
  gain: number;
  pitchRatio?: number;
  obstruction?: number;
  occlusion?: number;
  reverbSend?: number;
}

export interface SetParamParams {
  paramId: number;
  value: number;
  smoothMs?: number;
  valueU32?: number;
  isU32?: boolean;
}

export interface CommitAssetParams {
  assetId: number;
  slabByteOffset: number;
  sampleFrames: number;
  loopStartFrame?: number;
  loopEndFrame?: number;
  sampleRateHz?: number;
  channels: 1 | 2;
  format?: number;
  streamSlot?: number;
}

function clampUnorm16(v: number): number {
  if (!Number.isFinite(v) || v <= 0) return 0;
  if (v >= 1) return 65535;
  return Math.round(v * 65535) >>> 0;
}

function clampPitchQ8_8(ratio: number): number {
  if (!Number.isFinite(ratio) || ratio <= 0) return 256;
  const clamped = ratio < 0.125 ? 0.125 : ratio > 4.0 ? 4.0 : ratio;
  return Math.round(clamped * 256) & 0xffff;
}

/**
 * Reusable zero-allocation 32-byte `AudioCommandPacket` scratch encoder.
 * Writes directly into a fixed 32-byte `ArrayBuffer` exposed as an 8-word `Uint32Array`
 * for zero-GC enqueueing into either Mode A (`SabSpscAudioTransport`) or Mode B (`TransferablePoolAudioTransport`).
 */
export class AudioPacketScratchEncoder {
  public readonly buffer: ArrayBuffer;
  public readonly u32: Uint32Array;
  private readonly view: DataView;

  public constructor() {
    this.buffer = new ArrayBuffer(AUDIO_COMMAND_PACKET_BYTES);
    this.u32 = new Uint32Array(this.buffer, 0, AUDIO_COMMAND_PACKET_U32_WORDS);
    this.view = new DataView(this.buffer);
  }

  private clear(): void {
    const u = this.u32;
    u[0] = 0;
    u[1] = 0;
    u[2] = 0;
    u[3] = 0;
    u[4] = 0;
    u[5] = 0;
    u[6] = 0;
    u[7] = 0;
  }

  public encodeSetListenerPos(x: number, y: number, z: number, simTick = 0): Uint32Array {
    this.clear();
    const dv = this.view;
    dv.setUint8(AUDIO_PACKET_BYTE_OFFSETS.opcode, AudioOpcode.SetListenerPos);
    dv.setUint32(AUDIO_PACKET_BYTE_OFFSETS.assetOrTick, simTick >>> 0, true);
    dv.setFloat32(AUDIO_PACKET_BYTE_OFFSETS.voicePosXyz, x, true);
    dv.setFloat32(AUDIO_PACKET_BYTE_OFFSETS.voicePosXyz + 4, y, true);
    dv.setFloat32(AUDIO_PACKET_BYTE_OFFSETS.voicePosXyz + 8, z, true);
    return this.u32;
  }

  public encodeSetListenerRot(
    qx: number,
    qy: number,
    qz: number,
    qw: number,
    simTick = 0,
  ): Uint32Array {
    this.clear();
    const dv = this.view;
    dv.setUint8(AUDIO_PACKET_BYTE_OFFSETS.opcode, AudioOpcode.SetListenerRot);
    dv.setUint32(AUDIO_PACKET_BYTE_OFFSETS.assetOrTick, simTick >>> 0, true);
    dv.setFloat32(AUDIO_PACKET_BYTE_OFFSETS.listenerRotQuatXyzw, qx, true);
    dv.setFloat32(AUDIO_PACKET_BYTE_OFFSETS.listenerRotQuatXyzw + 4, qy, true);
    dv.setFloat32(AUDIO_PACKET_BYTE_OFFSETS.listenerRotQuatXyzw + 8, qz, true);
    dv.setFloat32(AUDIO_PACKET_BYTE_OFFSETS.listenerRotQuatXyzw + 12, qw, true);
    return this.u32;
  }

  public encodePlayVoice(p: PlayVoiceParams): Uint32Array {
    this.clear();
    const dv = this.view;
    const looping = p.looping ?? false;
    const spatial3d = p.spatial3d ?? true;
    dv.setUint8(AUDIO_PACKET_BYTE_OFFSETS.opcode, AudioOpcode.PlayVoice);
    dv.setUint8(
      AUDIO_PACKET_BYTE_OFFSETS.busAndFlags,
      packAudioBusAndFlags(p.busId, p.priorityTier, looping, spatial3d),
    );
    dv.setUint16(AUDIO_PACKET_BYTE_OFFSETS.voiceId, p.voiceId & 0xffff, true);
    dv.setUint32(AUDIO_PACKET_BYTE_OFFSETS.assetOrTick, p.assetId >>> 0, true);
    dv.setFloat32(AUDIO_PACKET_BYTE_OFFSETS.voicePosXyz, p.posX ?? 0, true);
    dv.setFloat32(AUDIO_PACKET_BYTE_OFFSETS.voicePosXyz + 4, p.posY ?? 0, true);
    dv.setFloat32(AUDIO_PACKET_BYTE_OFFSETS.voicePosXyz + 8, p.posZ ?? 0, true);
    dv.setUint16(AUDIO_PACKET_BYTE_OFFSETS.voiceGainUnorm16, clampUnorm16(p.gain ?? 1.0), true);
    dv.setUint16(
      AUDIO_PACKET_BYTE_OFFSETS.voicePitchQ8_8,
      clampPitchQ8_8(p.pitchRatio ?? 1.0),
      true,
    );
    dv.setUint16(
      AUDIO_PACKET_BYTE_OFFSETS.voiceObstructionUnorm16,
      clampUnorm16(p.obstruction ?? 0.0),
      true,
    );
    dv.setUint16(
      AUDIO_PACKET_BYTE_OFFSETS.voiceOcclusionUnorm16,
      clampUnorm16(p.occlusion ?? 0.0),
      true,
    );
    dv.setUint16(
      AUDIO_PACKET_BYTE_OFFSETS.voiceReverbSendUnorm16,
      clampUnorm16(p.reverbSend ?? 0.25),
      true,
    );
    dv.setUint16(
      AUDIO_PACKET_BYTE_OFFSETS.voiceFadeSamplesU16,
      (p.fadeSamples ?? 0) & 0xffff,
      true,
    );
    return this.u32;
  }

  public encodeUpdateVoiceSpatial(p: UpdateVoiceSpatialParams): Uint32Array {
    this.clear();
    const dv = this.view;
    dv.setUint8(AUDIO_PACKET_BYTE_OFFSETS.opcode, AudioOpcode.UpdateVoiceSpatial);
    dv.setUint16(AUDIO_PACKET_BYTE_OFFSETS.voiceId, p.voiceId & 0xffff, true);
    dv.setUint32(AUDIO_PACKET_BYTE_OFFSETS.assetOrTick, (p.simTick ?? 0) >>> 0, true);
    dv.setFloat32(AUDIO_PACKET_BYTE_OFFSETS.voicePosXyz, p.posX, true);
    dv.setFloat32(AUDIO_PACKET_BYTE_OFFSETS.voicePosXyz + 4, p.posY, true);
    dv.setFloat32(AUDIO_PACKET_BYTE_OFFSETS.voicePosXyz + 8, p.posZ, true);
    dv.setUint16(AUDIO_PACKET_BYTE_OFFSETS.voiceGainUnorm16, clampUnorm16(p.gain), true);
    dv.setUint16(
      AUDIO_PACKET_BYTE_OFFSETS.voicePitchQ8_8,
      p.pitchRatio !== undefined ? clampPitchQ8_8(p.pitchRatio) : 0,
      true,
    );
    dv.setUint16(
      AUDIO_PACKET_BYTE_OFFSETS.voiceObstructionUnorm16,
      clampUnorm16(p.obstruction ?? 0.0),
      true,
    );
    dv.setUint16(
      AUDIO_PACKET_BYTE_OFFSETS.voiceOcclusionUnorm16,
      clampUnorm16(p.occlusion ?? 0.0),
      true,
    );
    dv.setUint16(
      AUDIO_PACKET_BYTE_OFFSETS.voiceReverbSendUnorm16,
      clampUnorm16(p.reverbSend ?? 0.25),
      true,
    );
    return this.u32;
  }

  public encodeStopVoice(voiceId: number, fadeSamples = 0): Uint32Array {
    this.clear();
    const dv = this.view;
    dv.setUint8(AUDIO_PACKET_BYTE_OFFSETS.opcode, AudioOpcode.StopVoice);
    dv.setUint16(AUDIO_PACKET_BYTE_OFFSETS.voiceId, voiceId & 0xffff, true);
    dv.setUint16(AUDIO_PACKET_BYTE_OFFSETS.voiceFadeSamplesU16, fadeSamples & 0xffff, true);
    return this.u32;
  }

  public encodeSetBusGain(busId: number, gain: number): Uint32Array {
    this.clear();
    const dv = this.view;
    dv.setUint8(AUDIO_PACKET_BYTE_OFFSETS.opcode, AudioOpcode.SetBusGain);
    dv.setUint8(AUDIO_PACKET_BYTE_OFFSETS.busAndFlags, busId & 0x07);
    dv.setUint16(AUDIO_PACKET_BYTE_OFFSETS.voiceGainUnorm16, clampUnorm16(gain), true);
    return this.u32;
  }

  public encodeCommitAsset(p: CommitAssetParams): Uint32Array {
    this.clear();
    const dv = this.view;
    const fmt = (p.format ?? AudioSampleFormat.PcmF32) & 0x0f;
    const streamSlot = (p.streamSlot ?? 0xff) & 0xff;
    const enc = (p.channels & 0x0f) | (fmt << 4) | (streamSlot << 8);

    dv.setUint8(AUDIO_PACKET_BYTE_OFFSETS.opcode, AudioOpcode.CommitAsset);
    dv.setUint32(AUDIO_PACKET_BYTE_OFFSETS.assetOrTick, p.assetId >>> 0, true);
    dv.setUint32(AUDIO_PACKET_BYTE_OFFSETS.commitSlabByteOffset, p.slabByteOffset >>> 0, true);
    dv.setUint32(AUDIO_PACKET_BYTE_OFFSETS.commitSampleFrames, p.sampleFrames >>> 0, true);
    dv.setUint32(
      AUDIO_PACKET_BYTE_OFFSETS.commitLoopStartFrame,
      (p.loopStartFrame ?? 0) >>> 0,
      true,
    );
    dv.setUint32(
      AUDIO_PACKET_BYTE_OFFSETS.commitLoopEndFrame,
      (p.loopEndFrame ?? 0) >>> 0,
      true,
    );
    dv.setUint32(
      AUDIO_PACKET_BYTE_OFFSETS.commitSampleRateHz,
      (p.sampleRateHz ?? 48_000) >>> 0,
      true,
    );
    dv.setUint16(AUDIO_PACKET_BYTE_OFFSETS.commitEncodingAndChannels, enc & 0xffff, true);
    return this.u32;
  }

  public encodeSetParam(p: SetParamParams): Uint32Array {
    this.clear();
    const dv = this.view;
    const f32Val = Number.isFinite(p.value) ? p.value : 0;
    const u32Val =
      p.valueU32 !== undefined
        ? p.valueU32 >>> 0
        : f32Val >= 0
          ? Math.trunc(f32Val) >>> 0
          : 0;
    const flags = p.isU32 ? 0 : p.valueU32 === undefined ? 1 : 0;
    dv.setUint8(AUDIO_PACKET_BYTE_OFFSETS.opcode, AudioOpcode.SetParam);
    dv.setUint16(AUDIO_PACKET_BYTE_OFFSETS.paramId, p.paramId & 0xffff, true);
    dv.setUint16(AUDIO_PACKET_BYTE_OFFSETS.paramFlags, flags & 0xffff, true);
    dv.setFloat32(AUDIO_PACKET_BYTE_OFFSETS.paramValueF32, f32Val, true);
    dv.setFloat32(
      AUDIO_PACKET_BYTE_OFFSETS.paramSmoothMs,
      Number.isFinite(p.smoothMs) ? (p.smoothMs ?? 0) : 0,
      true,
    );
    dv.setUint32(AUDIO_PACKET_BYTE_OFFSETS.paramValueU32, u32Val, true);
    return this.u32;
  }
}
