import {
  AUDIO_COMMAND_PACKET_BYTES,
  AUDIO_COMMAND_PACKET_U32_WORDS,
  AUDIO_PACKET_BYTE_OFFSETS,
  AUDIO_PITCH_Q4_12_ONE,
  AUDIO_VOICE_EXT_FLAG_CONE,
  AUDIO_VOICE_EXT_FLAG_DOPPLER,
  AUDIO_VOICE_EXT_FLAG_LISTENER_VEL,
  AUDIO_VOICE_EXT_FLAG_REVERB_PRESET,
  AUDIO_VOICE_EXT_FLAG_START_OFFSET,
  AudioBusId,
  AudioOpcode,
  AudioParamId,
  AudioReverbPreset,
  AudioSampleFormat,
  packAudioBusAndFlags,
  packAudioGainQ2_14,
  packAudioPitchQ4_12,
  unpackAudioGainQ2_14,
  unpackAudioPitchQ4_12,
} from './abi.generated';

export {
  AudioBusId,
  AudioParamId,
  AudioReverbPreset,
  AudioSampleFormat,
  packAudioGainQ2_14,
  packAudioPitchQ4_12,
  unpackAudioGainQ2_14,
  unpackAudioPitchQ4_12,
};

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

export interface SetVoiceExtParams {
  voiceId?: number;
  startOffsetFrames?: number;
  reverbPreset?: number;
  velX?: number;
  velY?: number;
  velZ?: number;
  isListenerVel?: boolean;
  enableDoppler?: boolean;
  coneDirX?: number;
  coneDirY?: number;
  coneDirZ?: number;
  coneInnerCos?: number;
  coneOuterCos?: number;
  coneOuterGain?: number;
}

function clampUnorm16(v: number): number {
  if (!Number.isFinite(v) || v <= 0) return 0;
  if (v >= 1) return 65535;
  return Math.round(v * 65535) >>> 0;
}

function clampUnorm8(v: number): number {
  if (!Number.isFinite(v) || v <= 0) return 0;
  if (v >= 1) return 255;
  return Math.round(v * 255) & 0xff;
}

function clampSnorm16(v: number): number {
  if (!Number.isFinite(v)) return 0;
  const clamped = v < -1 ? -1 : v > 1 ? 1 : v;
  return Math.round(clamped * 32_767);
}

function clampCmPerSecI16(vMetersPerSec: number): number {
  if (!Number.isFinite(vMetersPerSec)) return 0;
  const cm = Math.round(vMetersPerSec * 100);
  return cm < -32_767 ? -32_767 : cm > 32_767 ? 32_767 : cm;
}

function clampPitchQ4_12(ratio: number): number {
  if (!Number.isFinite(ratio) || ratio <= 0) return AUDIO_PITCH_Q4_12_ONE;
  const clamped = ratio < 0.125 ? 0.125 : ratio > 4.0 ? 4.0 : ratio;
  return packAudioPitchQ4_12(clamped);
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
    dv.setUint16(AUDIO_PACKET_BYTE_OFFSETS.voiceGainQ2_14, packAudioGainQ2_14(p.gain ?? 1.0), true);
    dv.setUint16(
      AUDIO_PACKET_BYTE_OFFSETS.voicePitchQ4_12,
      clampPitchQ4_12(p.pitchRatio ?? 1.0),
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
    dv.setUint16(AUDIO_PACKET_BYTE_OFFSETS.voiceGainQ2_14, packAudioGainQ2_14(p.gain), true);
    dv.setUint16(
      AUDIO_PACKET_BYTE_OFFSETS.voicePitchQ4_12,
      p.pitchRatio !== undefined ? clampPitchQ4_12(p.pitchRatio) : 0,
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
    dv.setUint16(AUDIO_PACKET_BYTE_OFFSETS.voiceGainQ2_14, packAudioGainQ2_14(gain), true);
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

  public encodeSetVoiceExt(p: SetVoiceExtParams): Uint32Array {
    this.clear();
    const dv = this.view;
    let extFlags = 0;
    if (p.startOffsetFrames !== undefined) extFlags |= AUDIO_VOICE_EXT_FLAG_START_OFFSET;
    if (p.enableDoppler || (!p.isListenerVel && (p.velX !== undefined || p.velY !== undefined || p.velZ !== undefined))) {
      extFlags |= AUDIO_VOICE_EXT_FLAG_DOPPLER;
    }
    if (p.isListenerVel) extFlags |= AUDIO_VOICE_EXT_FLAG_LISTENER_VEL;
    if (p.reverbPreset !== undefined) extFlags |= AUDIO_VOICE_EXT_FLAG_REVERB_PRESET;
    if (
      p.coneDirX !== undefined ||
      p.coneDirY !== undefined ||
      p.coneDirZ !== undefined ||
      p.coneInnerCos !== undefined ||
      p.coneOuterCos !== undefined ||
      p.coneOuterGain !== undefined
    ) {
      extFlags |= AUDIO_VOICE_EXT_FLAG_CONE;
    }

    dv.setUint8(AUDIO_PACKET_BYTE_OFFSETS.opcode, AudioOpcode.SetVoiceExt);
    dv.setUint16(AUDIO_PACKET_BYTE_OFFSETS.voiceId, (p.voiceId ?? 0) & 0xffff, true);
    dv.setUint32(
      AUDIO_PACKET_BYTE_OFFSETS.voiceExtStartOffsetFrames,
      (p.startOffsetFrames ?? 0) >>> 0,
      true,
    );
    dv.setUint16(AUDIO_PACKET_BYTE_OFFSETS.voiceExtFlags, extFlags & 0xffff, true);
    dv.setUint8(AUDIO_PACKET_BYTE_OFFSETS.voiceExtReverbPreset, (p.reverbPreset ?? 0) & 0xff);
    dv.setUint8(
      AUDIO_PACKET_BYTE_OFFSETS.voiceExtConeOuterGainUnorm8,
      clampUnorm8(p.coneOuterGain ?? 1.0),
    );
    dv.setInt16(AUDIO_PACKET_BYTE_OFFSETS.voiceExtVelCmS, clampCmPerSecI16(p.velX ?? 0), true);
    dv.setInt16(AUDIO_PACKET_BYTE_OFFSETS.voiceExtVelCmS + 2, clampCmPerSecI16(p.velY ?? 0), true);
    dv.setInt16(AUDIO_PACKET_BYTE_OFFSETS.voiceExtVelCmS + 4, clampCmPerSecI16(p.velZ ?? 0), true);
    dv.setInt16(
      AUDIO_PACKET_BYTE_OFFSETS.voiceExtConeInnerCosSnorm16,
      clampSnorm16(p.coneInnerCos ?? 1.0),
      true,
    );
    dv.setInt16(
      AUDIO_PACKET_BYTE_OFFSETS.voiceExtConeDirSnorm16,
      clampSnorm16(p.coneDirX ?? 0),
      true,
    );
    dv.setInt16(
      AUDIO_PACKET_BYTE_OFFSETS.voiceExtConeDirSnorm16 + 2,
      clampSnorm16(p.coneDirY ?? 0),
      true,
    );
    dv.setInt16(
      AUDIO_PACKET_BYTE_OFFSETS.voiceExtConeDirSnorm16 + 4,
      clampSnorm16(p.coneDirZ ?? -1),
      true,
    );
    dv.setInt16(
      AUDIO_PACKET_BYTE_OFFSETS.voiceExtConeOuterCosSnorm16,
      clampSnorm16(p.coneOuterCos ?? -1.0),
      true,
    );
    return this.u32;
  }
}
